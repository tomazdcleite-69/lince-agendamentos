begin;

-- A post-lock recheck must see commits made while waiting for the slot lock.
create or replace function schedule_private.occupied_spots(p_session_id uuid) returns bigint
language sql volatile security invoker set search_path = '' as $$
  select count(*) from public.test_room_sessions s
  join public.bookings b on coalesce(b.assessment_modality, 'presencial') = 'presencial'
    and coalesce(b.status, 'confirmado') not in ('cancelado', 'cancelled')
  join public.booking_candidates c on c.booking_id = b.id
  where s.id = p_session_id
    and coalesce(c.candidate_status, 'confirmado') in ('confirmado', 'realizado', 'nao_compareceu')
    and ((coalesce(b.booking_type, 'principal') = 'principal'
        and coalesce(c.candidate_session_id, b.session_id) = s.id)
      or (b.booking_type = 'avulso' and b.scheduled_date = s.session_date
        and b.scheduled_time = s.start_time))
$$;

create index if not exists bookings_session_id_idx on public.bookings(session_id)
  where session_id is not null;

-- Counts every historical link, not only candidates currently occupying a spot.
create function schedule_private.session_links(p_session_id uuid)
returns table(linked_bookings bigint, linked_candidates bigint)
language sql volatile security invoker set search_path = '' as $$
  select
    (select count(*) from public.bookings b
      where b.session_id = s.id
        or (b.booking_type = 'avulso' and b.scheduled_date = s.session_date
          and b.scheduled_time = s.start_time)
        or exists (select 1 from public.booking_candidates c
          where c.booking_id = b.id and c.candidate_session_id = s.id)),
    (select count(*) from public.booking_candidates c
      join public.bookings b on b.id = c.booking_id
      where (coalesce(b.booking_type, 'principal') = 'principal'
          and coalesce(c.candidate_session_id, b.session_id) = s.id)
        or (b.booking_type = 'avulso' and b.scheduled_date = s.session_date
          and b.scheduled_time = s.start_time))
  from public.test_room_sessions s where s.id = p_session_id
$$;

create view public.schedule_admin_session_overview with (security_invoker = true) as
select s.id, s.session_date, s.start_time, s.capacity, s.status, s.created_at,
  occupancy.occupied_spots,
  s.capacity - occupancy.occupied_spots as available_spots,
  links.linked_bookings, links.linked_candidates
from public.test_room_sessions s
cross join lateral (select schedule_private.occupied_spots(s.id) as occupied_spots) occupancy
cross join lateral schedule_private.session_links(s.id) links;

create function public.admin_create_schedule_session(
  p_request_id uuid, p_operator_user_id uuid, p_date date, p_time time,
  p_capacity integer, p_status text, p_reason text
) returns uuid
language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_existing public.schedule_change_events%rowtype;
  v_session_id uuid;
  v_occupied bigint;
  v_links record;
  v_event_id uuid;
  v_reason text;
begin
  if p_request_id is null or p_operator_user_id is null or p_date is null or p_time is null
      or p_capacity is null or p_capacity <= 0 or p_status is null
      or p_status not in ('aberta', 'fechada')
      or p_date < (now() at time zone 'America/Sao_Paulo')::date
      or p_time >= time '24:00' then
    raise exception 'Dados da sessao invalidos.' using errcode = '22023';
  end if;
  v_reason := coalesce(nullif(trim(p_reason), ''), 'Sessao criada pela equipe.');
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('lince-schedule-request:' || p_request_id::text, 0));
  select * into v_existing from public.schedule_change_events where request_id = p_request_id;
  if found then
    if v_existing.operation <> 'create' or v_existing.operator_user_id <> p_operator_user_id
        or v_existing.reason is distinct from v_reason
        or (v_existing.new_date, v_existing.new_time, v_existing.new_capacity, v_existing.new_status)
          is distinct from (p_date, p_time, p_capacity, p_status) then
      raise exception 'Request ID reutilizado com dados diferentes.' using errcode = 'P0202';
    end if;
    return v_existing.destination_session_id;
  end if;

  perform schedule_private.lock_slot(p_date, p_time);
  if exists (select 1 from public.test_room_sessions
      where session_date = p_date and start_time = p_time) then
    raise exception 'Ja existe uma sessao neste horario.' using errcode = '23505';
  end if;
  insert into public.test_room_sessions(session_date, start_time, capacity, status)
    values (p_date, p_time, p_capacity, p_status) returning id into v_session_id;
  v_occupied := schedule_private.occupied_spots(v_session_id);
  if v_occupied > p_capacity then
    raise exception 'Capacidade menor que a ocupacao existente.' using errcode = 'P0201';
  end if;
  select * into v_links from schedule_private.session_links(v_session_id);
  insert into public.schedule_change_events(request_id, operator_user_id, operation,
    destination_session_id, new_date, new_time, new_capacity, new_status,
    affected_candidates, affected_bookings, reason)
  values (p_request_id, p_operator_user_id, 'create', v_session_id,
    p_date, p_time, p_capacity, p_status,
    v_links.linked_candidates, v_links.linked_bookings,
    v_reason)
  returning id into v_event_id;
  insert into public.schedule_change_booking_impacts(event_id, booking_id,
    booking_type, assessment_modality, company_name, contact_email)
  select v_event_id, b.id, 'avulso', coalesce(b.assessment_modality, 'presencial'),
    b.company_name, b.contact_email
  from public.bookings b where b.booking_type = 'avulso'
    and b.scheduled_date = p_date and b.scheduled_time = p_time;
  insert into public.schedule_change_candidate_impacts(event_id, candidate_id,
    booking_id, previous_session_id, next_session_id, candidate_status,
    archived_at, eligible, action)
  select v_event_id, c.id, b.id, v_session_id, v_session_id,
    coalesce(c.candidate_status, 'confirmado'), c.archived_at, false, 'preserved'
  from public.booking_candidates c join public.bookings b on b.id = c.booking_id
  where b.booking_type = 'avulso' and b.scheduled_date = p_date
    and b.scheduled_time = p_time;
  return v_session_id;
end $$;

create function public.admin_update_schedule_session(
  p_request_id uuid, p_operator_user_id uuid, p_session_id uuid,
  p_expected_date date, p_expected_time time, p_expected_capacity integer,
  p_expected_status text, p_expected_occupied integer,
  p_expected_linked_bookings integer, p_expected_linked_candidates integer,
  p_new_date date, p_new_time time, p_new_capacity integer,
  p_new_status text, p_reason text
) returns uuid
language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_existing public.schedule_change_events%rowtype;
  v_seen_date date;
  v_seen_time time;
  v_session public.test_room_sessions%rowtype;
  v_links record;
  v_occupied bigint;
  v_operation text;
  v_event_id uuid;
  v_reason text;
begin
  if p_request_id is null or p_operator_user_id is null or p_session_id is null
      or p_expected_date is null or p_expected_time is null or p_expected_capacity is null
      or p_expected_status is null or p_expected_occupied is null
      or p_expected_linked_bookings is null or p_expected_linked_candidates is null
      or p_new_date is null or p_new_time is null or p_new_capacity is null
      or p_new_capacity <= 0 or p_new_status is null
      or p_new_status not in ('aberta', 'fechada')
      or p_new_date < (now() at time zone 'America/Sao_Paulo')::date
      or p_new_time >= time '24:00' then
    raise exception 'Dados da sessao invalidos.' using errcode = '22023';
  end if;
  v_reason := coalesce(nullif(trim(p_reason), ''), 'Alteracao administrativa da agenda.');
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('lince-schedule-request:' || p_request_id::text, 0));
  select * into v_existing from public.schedule_change_events where request_id = p_request_id;
  if found then
    if v_existing.operator_user_id <> p_operator_user_id
        or v_existing.source_session_id <> p_session_id
        or v_existing.reason is distinct from v_reason
        or (v_existing.old_date, v_existing.old_time, v_existing.old_capacity, v_existing.old_status)
          is distinct from (p_expected_date, p_expected_time, p_expected_capacity, p_expected_status)
        or (v_existing.new_date, v_existing.new_time, v_existing.new_capacity, v_existing.new_status)
          is distinct from (p_new_date, p_new_time, p_new_capacity, p_new_status) then
      raise exception 'Request ID reutilizado com dados diferentes.' using errcode = 'P0202';
    end if;
    return p_session_id;
  end if;

  select session_date, start_time into v_seen_date, v_seen_time
    from public.test_room_sessions where id = p_session_id;
  if not found then
    raise exception 'Sessao nao encontrada.' using errcode = 'P0002';
  end if;
  if (v_seen_date, v_seen_time) <= (p_new_date, p_new_time) then
    perform schedule_private.lock_slot(v_seen_date, v_seen_time);
    if (v_seen_date, v_seen_time) <> (p_new_date, p_new_time) then
      perform schedule_private.lock_slot(p_new_date, p_new_time);
    end if;
  else
    perform schedule_private.lock_slot(p_new_date, p_new_time);
    perform schedule_private.lock_slot(v_seen_date, v_seen_time);
  end if;
  select * into v_session from public.test_room_sessions where id = p_session_id for update;
  if not found or (v_session.session_date, v_session.start_time) is distinct from
      (v_seen_date, v_seen_time) then
    raise exception 'Sessao alterada por outra operacao. Atualize a tela.' using errcode = 'P0202';
  end if;
  select * into v_links from schedule_private.session_links(p_session_id);
  v_occupied := schedule_private.occupied_spots(p_session_id);
  if (v_session.session_date, v_session.start_time, v_session.capacity, v_session.status,
      v_occupied, v_links.linked_bookings, v_links.linked_candidates) is distinct from
      (p_expected_date, p_expected_time, p_expected_capacity, p_expected_status,
      p_expected_occupied, p_expected_linked_bookings, p_expected_linked_candidates) then
    raise exception 'Sessao alterada por outra operacao. Atualize a tela.' using errcode = 'P0202';
  end if;
  if (v_session.session_date, v_session.start_time, v_session.capacity, v_session.status) =
      (p_new_date, p_new_time, p_new_capacity, p_new_status) then
    raise exception 'Nenhuma alteracao informada.' using errcode = '22023';
  end if;
  if (v_session.session_date, v_session.start_time) <> (p_new_date, p_new_time)
      and (v_links.linked_bookings > 0 or v_links.linked_candidates > 0) then
    raise exception 'Sessao possui agendamentos vinculados; remanejamento necessario.' using errcode = 'P0204';
  end if;
  if (v_session.session_date, v_session.start_time) = (p_new_date, p_new_time)
      and p_new_capacity < v_occupied then
    raise exception 'Capacidade menor que a ocupacao existente.' using errcode = 'P0201';
  end if;
  if (v_session.session_date, v_session.start_time) <> (p_new_date, p_new_time) then
    v_operation := 'move';
  elsif v_session.capacity <> p_new_capacity then
    v_operation := 'capacity';
  elsif p_new_status = 'aberta' then
    v_operation := 'open';
  else
    v_operation := 'close';
  end if;

  update public.test_room_sessions set session_date = p_new_date,
    start_time = p_new_time, capacity = p_new_capacity, status = p_new_status
    where id = p_session_id;
  v_occupied := schedule_private.occupied_spots(p_session_id);
  if v_occupied > p_new_capacity then
    raise exception 'Capacidade menor que a ocupacao existente.' using errcode = 'P0201';
  end if;
  select * into v_links from schedule_private.session_links(p_session_id);
  insert into public.schedule_change_events(request_id, operator_user_id, operation,
    source_session_id, destination_session_id, old_date, old_time,
    new_date, new_time, old_capacity, new_capacity, old_status, new_status,
    affected_candidates, affected_bookings, reason)
  values (p_request_id, p_operator_user_id, v_operation,
    p_session_id, p_session_id, v_session.session_date, v_session.start_time,
    p_new_date, p_new_time, v_session.capacity, p_new_capacity,
    v_session.status, p_new_status, v_links.linked_candidates,
    v_links.linked_bookings,
    v_reason)
  returning id into v_event_id;

  insert into public.schedule_change_booking_impacts(event_id, booking_id,
    booking_type, assessment_modality, company_name, contact_email)
  select v_event_id, b.id, coalesce(b.booking_type, 'principal'),
    coalesce(b.assessment_modality, 'presencial'), b.company_name, b.contact_email
  from public.bookings b
  where b.session_id = p_session_id
    or (b.booking_type = 'avulso' and b.scheduled_date = p_new_date
      and b.scheduled_time = p_new_time)
    or exists (select 1 from public.booking_candidates c
      where c.booking_id = b.id and c.candidate_session_id = p_session_id);

  insert into public.schedule_change_candidate_impacts(event_id, candidate_id,
    booking_id, previous_session_id, next_session_id, candidate_status,
    archived_at, eligible, action)
  select v_event_id, c.id, b.id, p_session_id, p_session_id,
    coalesce(c.candidate_status, 'confirmado'), c.archived_at, false, 'preserved'
  from public.booking_candidates c join public.bookings b on b.id = c.booking_id
  where (coalesce(b.booking_type, 'principal') = 'principal'
      and coalesce(c.candidate_session_id, b.session_id) = p_session_id)
    or (b.booking_type = 'avulso' and b.scheduled_date = p_new_date
      and b.scheduled_time = p_new_time);
  return p_session_id;
end $$;

revoke all on public.schedule_admin_session_overview from public, anon, authenticated, service_role;
grant select on public.schedule_admin_session_overview to service_role;
revoke all on function schedule_private.session_links(uuid) from public, anon, authenticated, service_role;
grant execute on function schedule_private.session_links(uuid) to service_role;
revoke all on function public.admin_create_schedule_session(uuid, uuid, date, time, integer, text, text),
  public.admin_update_schedule_session(uuid, uuid, uuid, date, time, integer, text,
    integer, integer, integer, date, time, integer, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_create_schedule_session(uuid, uuid, date, time, integer, text, text),
  public.admin_update_schedule_session(uuid, uuid, uuid, date, time, integer, text,
    integer, integer, integer, date, time, integer, text, text)
  to service_role;

notify pgrst, 'reload schema';

commit;
