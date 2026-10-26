begin;

alter table public.schedule_change_events
  add column preview_fingerprint text,
  add column moved_candidates integer not null default 0 check (moved_candidates >= 0),
  add column preserved_candidates integer not null default 0 check (preserved_candidates >= 0),
  add column affected_manual_bookings integer not null default 0 check (affected_manual_bookings >= 0);

-- A manual candidate with an explicit session follows that individual link;
-- legacy manual candidates continue to follow the booking's date and time.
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
      or (b.booking_type = 'avulso' and
        (c.candidate_session_id = s.id or (c.candidate_session_id is null
          and b.scheduled_date = s.session_date and b.scheduled_time = s.start_time))))
$$;

create or replace function schedule_private.session_links(p_session_id uuid)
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
        or (b.booking_type = 'avulso' and
          (c.candidate_session_id = s.id or (c.candidate_session_id is null
            and b.scheduled_date = s.session_date and b.scheduled_time = s.start_time))))
  from public.test_room_sessions s where s.id = p_session_id
$$;

create or replace view public.test_room_sessions_with_availability
with (security_invoker = true) as
with allocations as (
  select bc.id, bc.candidate_session_id, coalesce(bc.candidate_session_id, b.session_id) as session_id,
    b.booking_type, b.scheduled_date, b.scheduled_time
  from public.booking_candidates bc join public.bookings b on b.id = bc.booking_id
  where coalesce(b.assessment_modality, 'presencial') = 'presencial'
    and coalesce(b.status, 'confirmado') not in ('cancelado', 'cancelled')
    and coalesce(bc.candidate_status, 'confirmado') in ('confirmado', 'realizado', 'nao_compareceu')
)
select s.id, s.session_date, s.start_time, s.capacity, s.status,
  count(a.id) as occupied_spots, s.capacity - count(a.id) as available_spots
from public.test_room_sessions s
left join allocations a on
  (coalesce(a.booking_type, 'principal') = 'principal' and a.session_id = s.id)
  or (a.booking_type = 'avulso' and (a.candidate_session_id = s.id
    or (a.candidate_session_id is null and a.scheduled_date = s.session_date
      and a.scheduled_time = s.start_time)))
where s.status in ('aberta', 'aberto', 'open', 'active', 'available')
group by s.id, s.session_date, s.start_time, s.capacity, s.status;

create or replace view public.admin_booking_report_rows with (security_invoker = true) as
select b.id as booking_id, c.id as candidate_id,
  case when b.booking_type = 'avulso' then coalesce(s.session_date, b.scheduled_date)
    when b.assessment_modality = 'online' then (b.created_at at time zone 'America/Sao_Paulo')::date
    else s.session_date end as operational_date,
  case when b.booking_type = 'avulso' then coalesce(s.start_time, b.scheduled_time)
    when b.assessment_modality = 'online' then null else s.start_time end as operational_time,
  b.company_name, c.candidate_name, c.desired_role, b.notes, c.candidate_status,
  b.demand, b.requester_email, coalesce(b.booking_type, 'principal') as booking_type,
  b.assessment_modality, b.archived_at, c.archived_at as candidate_archived_at
from public.bookings b join public.booking_candidates c on c.booking_id = b.id
left join public.test_room_sessions s on s.id = coalesce(c.candidate_session_id, b.session_id);

create function schedule_private.move_state(
  p_session_id uuid, p_date date, p_time time, p_capacity integer, p_status text
) returns jsonb
language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_source public.test_room_sessions%rowtype;
  v_destination uuid;
  v_source_rows jsonb;
  v_destination_rows jsonb;
  v_eligible integer;
  v_preserved integer;
  v_bookings integer;
  v_manual integer;
  v_destination_occupied integer;
  v_conflicts jsonb := '[]'::jsonb;
  v_warnings jsonb := '[]'::jsonb;
  v_fingerprint text;
begin
  select * into v_source from public.test_room_sessions where id = p_session_id;
  if not found then
    raise exception 'Sessao nao encontrada.' using errcode = 'P0002';
  end if;
  select id into v_destination from public.test_room_sessions
    where session_date = p_date and start_time = p_time and id <> p_session_id;

  with linked as (
    select b.id as booking_id, c.id as candidate_id,
      coalesce(b.booking_type, 'principal') as booking_type,
      coalesce(b.assessment_modality, 'presencial') as modality,
      b.session_id, b.scheduled_date, b.scheduled_time, b.status as booking_status,
      b.archived_at as booking_archived_at, b.company_name, b.contact_email,
      c.candidate_session_id, coalesce(c.candidate_status, 'confirmado') as candidate_status,
      c.archived_at as candidate_archived_at,
      (coalesce(c.candidate_status, 'confirmado') = 'confirmado'
        and c.archived_at is null and b.archived_at is null
        and coalesce(b.status, 'confirmado') in ('solicitado', 'confirmado', 'aguardando_informacoes')
        and coalesce(b.assessment_modality, 'presencial') = 'presencial') as eligible
    from public.bookings b join public.booking_candidates c on c.booking_id = b.id
    where (coalesce(b.booking_type, 'principal') = 'principal'
        and coalesce(c.candidate_session_id, b.session_id) = p_session_id)
      or (b.booking_type = 'avulso' and
        (c.candidate_session_id = p_session_id or (c.candidate_session_id is null
          and b.scheduled_date = v_source.session_date
          and b.scheduled_time = v_source.start_time)))
  )
  select coalesce(jsonb_agg(to_jsonb(linked) order by candidate_id), '[]'::jsonb),
    count(*) filter (where eligible), count(*) filter (where not eligible),
    count(distinct booking_id), count(distinct booking_id) filter (where booking_type = 'avulso' and eligible)
  into v_source_rows, v_eligible, v_preserved, v_bookings, v_manual from linked;

  with destination as (
    select b.id as booking_id, c.id as candidate_id, b.status as booking_status,
      b.archived_at as booking_archived_at, b.scheduled_date, b.scheduled_time,
      b.contact_email, c.candidate_session_id, c.candidate_status, c.archived_at,
      (coalesce(b.status, 'confirmado') not in ('cancelado', 'cancelled')
        and coalesce(c.candidate_status, 'confirmado') in ('confirmado', 'realizado', 'nao_compareceu')) as occupied
    from public.bookings b join public.booking_candidates c on c.booking_id = b.id
    where b.booking_type = 'avulso' and b.scheduled_date = p_date
      and b.scheduled_time = p_time and c.candidate_session_id is null
  )
  select coalesce(jsonb_agg(to_jsonb(destination) order by candidate_id), '[]'::jsonb),
    count(*) filter (where occupied)
  into v_destination_rows, v_destination_occupied from destination;

  if (v_source.session_date, v_source.start_time) = (p_date, p_time) then
    v_conflicts := v_conflicts || '"Informe outra data ou horario."'::jsonb;
  end if;
  if p_date < (now() at time zone 'America/Sao_Paulo')::date
      or (p_date = (now() at time zone 'America/Sao_Paulo')::date
        and p_time <= (now() at time zone 'America/Sao_Paulo')::time) then
    v_conflicts := v_conflicts || '"O destino precisa ser futuro."'::jsonb;
  end if;
  if v_destination is not null then
    v_conflicts := v_conflicts || '"Ja existe outra sessao no destino; mesclagem nao permitida."'::jsonb;
  end if;
  if p_capacity < v_destination_occupied + v_eligible then
    v_conflicts := v_conflicts || '"Capacidade insuficiente para os candidatos e avulsos no destino."'::jsonb;
  end if;
  if v_preserved > 0 then
    v_warnings := v_warnings || '"Registros historicos permanecerao na sessao original."'::jsonb;
  end if;
  if v_manual > 0 then
    v_warnings := v_warnings || '"Avulsos elegiveis serao remanejados individualmente."'::jsonb;
  end if;

  v_fingerprint := md5(jsonb_build_object(
    'source', jsonb_build_object('id', v_source.id, 'date', v_source.session_date,
      'time', v_source.start_time, 'capacity', v_source.capacity, 'status', v_source.status),
    'source_rows', v_source_rows, 'destination_rows', v_destination_rows,
    'destination_session', v_destination,
    'requested', jsonb_build_object('date', p_date, 'time', p_time,
      'capacity', p_capacity, 'status', p_status))::text);

  return jsonb_build_object(
    'source_session_id', p_session_id, 'old_date', v_source.session_date,
    'old_time', v_source.start_time, 'new_date', p_date, 'new_time', p_time,
    'capacity', p_capacity, 'status', p_status,
    'affected_bookings', v_bookings, 'eligible_candidates', v_eligible,
    'affected_manual_bookings', v_manual, 'preserved_candidates', v_preserved,
    'destination_occupied', v_destination_occupied,
    'destination_available', p_capacity - v_destination_occupied - v_eligible,
    'email_count', (select count(distinct value->>'booking_id')
      from jsonb_array_elements(v_source_rows) where (value->>'eligible')::boolean),
    'conflicts', v_conflicts, 'warnings', v_warnings,
    'can_confirm', jsonb_array_length(v_conflicts) = 0,
    'fingerprint', v_fingerprint);
end $$;

create function public.admin_preview_schedule_move(
  p_session_id uuid, p_new_date date, p_new_time time,
  p_new_capacity integer, p_new_status text
) returns jsonb
language plpgsql volatile security invoker set search_path = '' as $$
begin
  if p_session_id is null or p_new_date is null or p_new_time is null
      or p_new_capacity is null or p_new_capacity < 1 or p_new_capacity > 10000
      or p_new_status not in ('aberta', 'fechada') then
    raise exception 'Dados da previa invalidos.' using errcode = '22023';
  end if;
  return schedule_private.move_state(
    p_session_id, p_new_date, p_new_time, p_new_capacity, p_new_status);
end $$;

create function public.admin_move_schedule_session(
  p_request_id uuid, p_operator_user_id uuid, p_session_id uuid,
  p_new_date date, p_new_time time, p_new_capacity integer,
  p_new_status text, p_reason text, p_preview_fingerprint text
) returns uuid
language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_existing public.schedule_change_events%rowtype;
  v_source public.test_room_sessions%rowtype;
  v_seen_date date;
  v_seen_time time;
  v_state jsonb;
  v_reason text;
  v_destination_id uuid;
  v_event_id uuid;
  v_count integer;
begin
  if p_request_id is null or p_operator_user_id is null or p_session_id is null
      or p_new_date is null or p_new_time is null or p_new_capacity is null
      or p_new_capacity < 1 or p_new_capacity > 10000
      or p_new_status not in ('aberta', 'fechada')
      or p_preview_fingerprint !~ '^[0-9a-f]{32}$'
      or p_preview_fingerprint is null or length(trim(coalesce(p_reason, ''))) > 1000 then
    raise exception 'Dados do remanejamento invalidos.' using errcode = '22023';
  end if;
  v_reason := coalesce(nullif(trim(p_reason), ''), 'Remanejamento administrativo da agenda.');
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('lince-schedule-request:' || p_request_id::text, 0));
  select * into v_existing from public.schedule_change_events where request_id = p_request_id;
  if found then
    if v_existing.operation <> 'move' or v_existing.operator_user_id <> p_operator_user_id
        or v_existing.source_session_id <> p_session_id
        or v_existing.reason is distinct from v_reason
        or v_existing.preview_fingerprint is distinct from p_preview_fingerprint
        or (v_existing.new_date, v_existing.new_time, v_existing.new_capacity, v_existing.new_status)
          is distinct from (p_new_date, p_new_time, p_new_capacity, p_new_status) then
      raise exception 'Request ID reutilizado com dados diferentes.' using errcode = 'P0202';
    end if;
    return v_existing.destination_session_id;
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

  -- Booking locks precede session-row locks to remain compatible with report archiving.
  perform b.id from public.bookings b where b.session_id = p_session_id
    or (b.booking_type = 'avulso' and
      ((b.scheduled_date = v_seen_date and b.scheduled_time = v_seen_time)
        or (b.scheduled_date = p_new_date and b.scheduled_time = p_new_time)))
    or exists (select 1 from public.booking_candidates c
      where c.booking_id = b.id and c.candidate_session_id = p_session_id)
  order by b.id for update;
  perform c.id from public.booking_candidates c join public.bookings b on b.id = c.booking_id
    where b.session_id = p_session_id
      or (b.booking_type = 'avulso' and
        ((b.scheduled_date = v_seen_date and b.scheduled_time = v_seen_time)
          or (b.scheduled_date = p_new_date and b.scheduled_time = p_new_time)))
      or c.candidate_session_id = p_session_id
    order by c.id for update of c;

  select * into v_source from public.test_room_sessions where id = p_session_id for update;
  if not found or (v_source.session_date, v_source.start_time)
      is distinct from (v_seen_date, v_seen_time) then
    raise exception 'Sessao alterada. Atualize a previa.' using errcode = 'P0202';
  end if;
  v_state := schedule_private.move_state(
    p_session_id, p_new_date, p_new_time, p_new_capacity, p_new_status);
  if v_state->>'fingerprint' is distinct from p_preview_fingerprint then
    raise exception 'Os impactos mudaram. Atualize a previa.' using errcode = 'P0202';
  end if;
  if not (v_state->>'can_confirm')::boolean then
    raise exception 'A previa apresenta conflitos impeditivos.' using errcode = 'P0205';
  end if;

  insert into public.test_room_sessions(session_date, start_time, capacity, status)
    values (p_new_date, p_new_time, p_new_capacity, p_new_status)
    returning id into v_destination_id;
  if schedule_private.occupied_spots(v_destination_id)
      + (v_state->>'eligible_candidates')::integer > p_new_capacity then
    raise exception 'Capacidade insuficiente no destino.' using errcode = 'P0201';
  end if;

  insert into public.schedule_change_events(request_id, operator_user_id, operation,
    source_session_id, destination_session_id, old_date, old_time,
    new_date, new_time, old_capacity, new_capacity, old_status, new_status,
    affected_candidates, affected_bookings, moved_candidates, preserved_candidates,
    affected_manual_bookings, preview_fingerprint, reason)
  values (p_request_id, p_operator_user_id, 'move', p_session_id, v_destination_id,
    v_source.session_date, v_source.start_time, p_new_date, p_new_time,
    v_source.capacity, p_new_capacity, v_source.status, p_new_status,
    (v_state->>'eligible_candidates')::integer + (v_state->>'preserved_candidates')::integer,
    (v_state->>'affected_bookings')::integer,
    (v_state->>'eligible_candidates')::integer, (v_state->>'preserved_candidates')::integer,
    (v_state->>'affected_manual_bookings')::integer, p_preview_fingerprint, v_reason)
    returning id into v_event_id;

  insert into public.schedule_change_booking_impacts(event_id, booking_id,
    booking_type, assessment_modality, company_name, contact_email)
  select distinct v_event_id, b.id, coalesce(b.booking_type, 'principal'),
    coalesce(b.assessment_modality, 'presencial'), b.company_name, b.contact_email
  from public.bookings b join public.booking_candidates c on c.booking_id = b.id
  where (coalesce(b.booking_type, 'principal') = 'principal'
      and coalesce(c.candidate_session_id, b.session_id) = p_session_id)
    or (b.booking_type = 'avulso' and
      (c.candidate_session_id = p_session_id or (c.candidate_session_id is null
        and b.scheduled_date = v_seen_date and b.scheduled_time = v_seen_time)));

  insert into public.schedule_change_candidate_impacts(event_id, candidate_id,
    booking_id, previous_session_id, next_session_id, candidate_status,
    archived_at, eligible, action)
  select v_event_id, c.id, b.id, p_session_id,
    case when coalesce(c.candidate_status, 'confirmado') = 'confirmado'
        and c.archived_at is null and b.archived_at is null
        and coalesce(b.status, 'confirmado') in ('solicitado', 'confirmado', 'aguardando_informacoes')
        and coalesce(b.assessment_modality, 'presencial') = 'presencial'
      then v_destination_id else p_session_id end,
    coalesce(c.candidate_status, 'confirmado'), c.archived_at,
    (coalesce(c.candidate_status, 'confirmado') = 'confirmado'
      and c.archived_at is null and b.archived_at is null
      and coalesce(b.status, 'confirmado') in ('solicitado', 'confirmado', 'aguardando_informacoes')
      and coalesce(b.assessment_modality, 'presencial') = 'presencial'),
    case when coalesce(c.candidate_status, 'confirmado') = 'confirmado'
        and c.archived_at is null and b.archived_at is null
        and coalesce(b.status, 'confirmado') in ('solicitado', 'confirmado', 'aguardando_informacoes')
        and coalesce(b.assessment_modality, 'presencial') = 'presencial'
      then 'moved' else 'preserved' end
  from public.bookings b join public.booking_candidates c on c.booking_id = b.id
  where (coalesce(b.booking_type, 'principal') = 'principal'
      and coalesce(c.candidate_session_id, b.session_id) = p_session_id)
    or (b.booking_type = 'avulso' and
      (c.candidate_session_id = p_session_id or (c.candidate_session_id is null
        and b.scheduled_date = v_seen_date and b.scheduled_time = v_seen_time)));

  update public.booking_candidates c set candidate_session_id = v_destination_id,
    rescheduled_at = now()
  from public.schedule_change_candidate_impacts i
  where i.event_id = v_event_id and i.candidate_id = c.id and i.action = 'moved';

  update public.bookings b set scheduled_date = p_new_date, scheduled_time = p_new_time
  where b.booking_type = 'avulso'
    and exists (select 1 from public.schedule_change_candidate_impacts i
      where i.event_id = v_event_id and i.booking_id = b.id and i.action = 'moved')
    and not exists (select 1 from public.booking_candidates c where c.booking_id = b.id
      and not exists (select 1 from public.schedule_change_candidate_impacts i
        where i.event_id = v_event_id and i.candidate_id = c.id and i.action = 'moved'));

  update public.test_room_sessions set status = 'fechada' where id = p_session_id;
  if schedule_private.occupied_spots(v_destination_id) > p_new_capacity then
    raise exception 'Capacidade insuficiente no destino.' using errcode = 'P0201';
  end if;
  select count(*) into v_count from public.schedule_change_candidate_impacts where event_id = v_event_id;
  if v_count <> (v_state->>'eligible_candidates')::integer
      + (v_state->>'preserved_candidates')::integer then
    raise exception 'Impactos inconsistentes.' using errcode = 'P0202';
  end if;
  select count(*) into v_count from public.schedule_change_booking_impacts where event_id = v_event_id;
  if v_count <> (v_state->>'affected_bookings')::integer then
    raise exception 'Impactos inconsistentes.' using errcode = 'P0202';
  end if;

  insert into public.schedule_notification_outbox(event_id, booking_id,
    recipient_email, company_name, old_date, old_time, new_date, new_time)
  select v_event_id, i.booking_id, i.contact_email, i.company_name,
    v_seen_date, v_seen_time, p_new_date, p_new_time
  from public.schedule_change_booking_impacts i where i.event_id = v_event_id
    and exists (select 1 from public.schedule_change_candidate_impacts c
      where c.event_id = v_event_id and c.booking_id = i.booking_id and c.action = 'moved');
  insert into public.schedule_internal_alerts(event_id) values (v_event_id);
  return v_destination_id;
end $$;

revoke all on function schedule_private.move_state(uuid, date, time, integer, text),
  public.admin_preview_schedule_move(uuid, date, time, integer, text),
  public.admin_move_schedule_session(uuid, uuid, uuid, date, time, integer, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function schedule_private.move_state(uuid, date, time, integer, text),
  public.admin_preview_schedule_move(uuid, date, time, integer, text),
  public.admin_move_schedule_session(uuid, uuid, uuid, date, time, integer, text, text, text)
  to service_role;

notify pgrst, 'reload schema';
commit;
