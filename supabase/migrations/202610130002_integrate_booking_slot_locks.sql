begin;

-- All writers of a physical slot take its advisory lock before row locks.
create or replace function public.lock_booking_session(p_session_id uuid, p_spots integer, p_public boolean)
returns void language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_date date;
  v_time time;
  s public.test_room_sessions%rowtype;
  available bigint;
begin
  if p_spots is null or p_spots <= 0 then
    raise exception 'Quantidade de candidatos invalida.' using errcode = '22023';
  end if;
  select session_date, start_time into v_date, v_time
  from public.test_room_sessions where id = p_session_id;
  if not found then
    raise exception 'Sessao nao encontrada.' using errcode = 'P0002';
  end if;

  perform schedule_private.lock_slot(v_date, v_time);
  select * into s from public.test_room_sessions where id = p_session_id for update;
  if not found or s.session_date is distinct from v_date or s.start_time is distinct from v_time then
    raise exception 'A sessao mudou durante a reserva.' using errcode = 'P0005';
  end if;
  if p_public and s.status not in ('aberta', 'aberto', 'open', 'active', 'available') then
    raise exception 'Sessao nao esta aberta.' using errcode = 'P0003';
  end if;
  if p_public and s.session_date < (now() at time zone 'America/Sao_Paulo')::date then
    raise exception 'Nao e possivel agendar datas anteriores a hoje.' using errcode = 'P0004';
  end if;

  available := s.capacity - schedule_private.occupied_spots(s.id);
  if available < p_spots then
    raise exception 'A sessao nao possui vagas suficientes.' using errcode = 'P0001', detail = available::text;
  end if;
end $$;

-- An avulso must lock its logical slot even when no public session exists.
create or replace function public.create_manual_booking(p_booking jsonb, p_candidate jsonb)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare
  v_id uuid;
  v_session uuid;
  v_date date;
  v_time time;
begin
  v_date := (p_booking->>'scheduled_date')::date;
  v_time := (p_booking->>'scheduled_time')::time;
  perform schedule_private.lock_slot(v_date, v_time);
  select id into v_session from public.test_room_sessions
    where session_date = v_date and start_time = v_time;
  if v_session is not null then
    perform public.lock_booking_session(v_session, 1, false);
  end if;
  if p_booking->>'service_company' is null or p_booking->>'service_company' not in ('lince', 'psicoespaco') then
    raise exception 'Empresa do servico obrigatoria.' using errcode = '22023';
  end if;
  insert into public.bookings(booking_type, assessment_modality, session_id, scheduled_date,
    scheduled_time, demand, requester_email, company_name, contact_name, contact_email,
    contact_phone, notes, candidates_count, service_company, status, public_token)
  values ('avulso', 'presencial', null, v_date, v_time,
    p_booking->>'demand', p_booking->>'requester_email',
    p_booking->>'company_name', p_booking->>'contact_name', p_booking->>'contact_email',
    p_booking->>'contact_phone', p_booking->>'notes', 1, p_booking->>'service_company', 'confirmado', p_booking->>'public_token')
  returning id into v_id;
  insert into public.booking_candidates(booking_id, candidate_session_id, candidate_name, desired_role, candidate_status)
    values (v_id, null, p_candidate->>'candidate_name', p_candidate->>'desired_role', 'confirmado');
  insert into public.status_history(booking_id, changed_by, new_status, note)
    values (v_id, p_booking->>'requester_email', 'confirmado', 'Agendamento avulso criado pela equipe.');
  return v_id;
end $$;

-- One PostgREST RPC call is one database transaction: no preflight read is trusted.
create function public.reschedule_public_candidate(p_token text, p_candidate_id uuid, p_new_session_id uuid)
returns boolean language plpgsql volatile security invoker set search_path = '' as $$
declare
  initial_booking record;
  initial_candidate record;
  current_booking record;
  current_candidate record;
  source_id uuid;
  source_date date;
  source_time time;
  destination_date date;
  destination_time time;
  current_date_value date;
  current_time_value time;
  destination_status text;
  destination_capacity integer;
  remaining bigint;
  updated_count integer;
begin
  if nullif(p_token, '') is null or p_candidate_id is null or p_new_session_id is null then
    raise exception 'Dados do reagendamento invalidos.' using errcode = '22023';
  end if;
  select id, session_id, assessment_modality, booking_type, status, archived_at
    into initial_booking from public.bookings
    where public_token = p_token and (booking_type = 'principal' or booking_type is null);
  if not found then
    raise exception 'Agendamento nao encontrado.' using errcode = 'P0002';
  end if;
  if initial_booking.assessment_modality <> 'presencial' then
    raise exception 'Avaliacao online nao possui sessao presencial.' using errcode = 'P0003';
  end if;
  select candidate_session_id, candidate_status, archived_at
    into initial_candidate from public.booking_candidates
    where id = p_candidate_id and booking_id = initial_booking.id;
  if not found then
    raise exception 'Candidato nao encontrado.' using errcode = 'P0006';
  end if;
  source_id := coalesce(initial_candidate.candidate_session_id, initial_booking.session_id);
  select session_date, start_time into source_date, source_time
    from public.test_room_sessions where id = source_id;
  if not found then
    raise exception 'Sessao de origem nao encontrada.' using errcode = 'P0007';
  end if;
  select session_date, start_time into destination_date, destination_time
    from public.test_room_sessions where id = p_new_session_id;
  if not found then
    raise exception 'Nova sessao nao encontrada.' using errcode = 'P0008';
  end if;

  if (source_date, source_time) <= (destination_date, destination_time) then
    perform schedule_private.lock_slot(source_date, source_time);
    if (source_date, source_time) <> (destination_date, destination_time) then
      perform schedule_private.lock_slot(destination_date, destination_time);
    end if;
  else
    perform schedule_private.lock_slot(destination_date, destination_time);
    perform schedule_private.lock_slot(source_date, source_time);
  end if;

  perform id from public.test_room_sessions
    where id in (source_id, p_new_session_id) order by id for update;
  select session_date, start_time into current_date_value, current_time_value
    from public.test_room_sessions where id = source_id;
  if not found or (current_date_value, current_time_value) is distinct from (source_date, source_time) then
    raise exception 'A sessao de origem mudou.' using errcode = 'P0009';
  end if;
  select session_date, start_time, status, capacity
    into current_date_value, current_time_value, destination_status, destination_capacity
    from public.test_room_sessions where id = p_new_session_id;
  if not found or (current_date_value, current_time_value) is distinct from (destination_date, destination_time) then
    raise exception 'A nova sessao mudou.' using errcode = 'P0009';
  end if;

  select id, session_id, assessment_modality, booking_type, status, archived_at
    into current_booking from public.bookings where id = initial_booking.id for update;
  if not found or current_booking.assessment_modality <> 'presencial'
      or coalesce(current_booking.booking_type, 'principal') <> 'principal'
      or current_booking.status in ('cancelado', 'realizado', 'nao_compareceu')
      or current_booking.archived_at is not null then
    raise exception 'Este agendamento nao pode ser alterado.' using errcode = 'P0010';
  end if;
  select candidate_session_id, candidate_status, archived_at
    into current_candidate from public.booking_candidates
    where id = p_candidate_id and booking_id = current_booking.id for update;
  if not found or current_candidate.candidate_status <> 'confirmado'
      or current_candidate.archived_at is not null then
    raise exception 'Este candidato nao pode ser reagendado.' using errcode = 'P0010';
  end if;
  if coalesce(current_candidate.candidate_session_id, current_booking.session_id) is distinct from source_id then
    raise exception 'A avaliacao ja foi atualizada.' using errcode = 'P0011';
  end if;
  if source_id = p_new_session_id then
    return true;
  end if;
  if destination_status not in ('aberta', 'aberto', 'open', 'active', 'available') then
    raise exception 'A nova sessao nao esta aberta.' using errcode = 'P0012';
  end if;
  if destination_date < (now() at time zone 'America/Sao_Paulo')::date then
    raise exception 'Nao e possivel reagendar para uma data passada.' using errcode = 'P0013';
  end if;
  remaining := destination_capacity - schedule_private.occupied_spots(p_new_session_id);
  if remaining <= 0 then
    raise exception 'A nova sessao nao possui vagas.' using errcode = 'P0001';
  end if;
  update public.booking_candidates set candidate_session_id = p_new_session_id
    where id = p_candidate_id and booking_id = current_booking.id and candidate_status = 'confirmado';
  get diagnostics updated_count = row_count;
  if updated_count <> 1 then
    raise exception 'A avaliacao ja foi atualizada.' using errcode = 'P0011';
  end if;
  return true;
end $$;

revoke all on function public.reschedule_public_candidate(text, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.reschedule_public_candidate(text, uuid, uuid) to service_role;

commit;
