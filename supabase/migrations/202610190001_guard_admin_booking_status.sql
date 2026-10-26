begin;

-- A booking status change and its history must commit together. Slot locks
-- serialize capacity changes with public, manual and rescheduling writers.
create function public.admin_set_booking_status(
  p_booking_id uuid, p_new_status text, p_note text, p_operator_user_id uuid
) returns table(old_status text, new_status text)
language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_initial public.bookings%rowtype;
  v_current public.bookings%rowtype;
  v_candidates_before jsonb;
  v_candidates_after jsonb;
  v_slot record;
  v_session public.test_room_sessions%rowtype;
  v_added bigint;
begin
  if p_booking_id is null or p_operator_user_id is null or p_new_status not in
      ('solicitado', 'confirmado', 'aguardando_informacoes', 'cancelado', 'realizado', 'nao_compareceu') then
    raise exception 'Dados de atualizacao invalidos.' using errcode = '22023';
  end if;

  select * into v_initial from public.bookings where id = p_booking_id;
  if not found then
    raise exception 'Agendamento nao encontrado.' using errcode = 'P0002';
  end if;
  select coalesce(jsonb_agg(to_jsonb(c) order by c.id), '[]'::jsonb)
    into v_candidates_before from public.booking_candidates c where c.booking_id = p_booking_id;

  if coalesce(v_initial.assessment_modality, 'presencial') = 'presencial' then
    for v_slot in
      select distinct x.slot_date, x.slot_time from (
        select coalesce(s.session_date,
            case when v_initial.booking_type = 'avulso' and c.candidate_session_id is null
              then v_initial.scheduled_date end) as slot_date,
          coalesce(s.start_time,
            case when v_initial.booking_type = 'avulso' and c.candidate_session_id is null
              then v_initial.scheduled_time end) as slot_time
        from public.booking_candidates c
        left join public.test_room_sessions s on s.id =
          case when v_initial.booking_type = 'avulso' then c.candidate_session_id
            else coalesce(c.candidate_session_id, v_initial.session_id) end
        where c.booking_id = p_booking_id
      ) x where x.slot_date is not null and x.slot_time is not null
      order by x.slot_date, x.slot_time
    loop
      perform schedule_private.lock_slot(v_slot.slot_date, v_slot.slot_time);
    end loop;
  end if;

  select * into v_current from public.bookings where id = p_booking_id for update;
  if not found or (v_current.status, v_current.session_id, v_current.booking_type,
      v_current.assessment_modality, v_current.scheduled_date, v_current.scheduled_time)
      is distinct from (v_initial.status, v_initial.session_id, v_initial.booking_type,
      v_initial.assessment_modality, v_initial.scheduled_date, v_initial.scheduled_time) then
    raise exception 'Agendamento alterado durante a atualizacao.' using errcode = 'P0005';
  end if;

  perform c.id from public.booking_candidates c where c.booking_id = p_booking_id
    order by c.id for update;
  select coalesce(jsonb_agg(to_jsonb(c) order by c.id), '[]'::jsonb)
    into v_candidates_after from public.booking_candidates c where c.booking_id = p_booking_id;
  if v_candidates_after is distinct from v_candidates_before then
    raise exception 'Candidatos alterados durante a atualizacao.' using errcode = 'P0005';
  end if;

  if coalesce(v_current.assessment_modality, 'presencial') = 'presencial'
      and coalesce(v_current.status, 'confirmado') in ('cancelado', 'cancelled')
      and p_new_status <> 'cancelado' then
    for v_slot in
      select distinct x.slot_date, x.slot_time from (
        select coalesce(s.session_date,
            case when v_current.booking_type = 'avulso' and c.candidate_session_id is null
              then v_current.scheduled_date end) as slot_date,
          coalesce(s.start_time,
            case when v_current.booking_type = 'avulso' and c.candidate_session_id is null
              then v_current.scheduled_time end) as slot_time
        from public.booking_candidates c
        left join public.test_room_sessions s on s.id =
          case when v_current.booking_type = 'avulso' then c.candidate_session_id
            else coalesce(c.candidate_session_id, v_current.session_id) end
        where c.booking_id = p_booking_id
          and coalesce(c.candidate_status, 'confirmado') in ('confirmado', 'realizado', 'nao_compareceu')
      ) x where x.slot_date is not null and x.slot_time is not null
      order by x.slot_date, x.slot_time
    loop
      select * into v_session from public.test_room_sessions
        where session_date = v_slot.slot_date and start_time = v_slot.slot_time for update;
      if found then
        select count(*) into v_added from public.booking_candidates c
          left join public.test_room_sessions s on s.id =
            case when v_current.booking_type = 'avulso' then c.candidate_session_id
              else coalesce(c.candidate_session_id, v_current.session_id) end
          where c.booking_id = p_booking_id
            and coalesce(c.candidate_status, 'confirmado') in ('confirmado', 'realizado', 'nao_compareceu')
            and (coalesce(s.session_date,
              case when v_current.booking_type = 'avulso' and c.candidate_session_id is null
                then v_current.scheduled_date end),
              coalesce(s.start_time,
              case when v_current.booking_type = 'avulso' and c.candidate_session_id is null
                then v_current.scheduled_time end)) = (v_slot.slot_date, v_slot.slot_time);
        if schedule_private.occupied_spots(v_session.id) + v_added > v_session.capacity then
          raise exception 'A sessao nao possui vagas suficientes.' using errcode = 'P0001';
        end if;
      end if;
    end loop;
  end if;

  update public.bookings set status = p_new_status where id = p_booking_id;
  insert into public.status_history(booking_id, old_status, new_status, changed_by, note)
    values (p_booking_id, v_current.status, p_new_status, p_operator_user_id::text,
      nullif(btrim(p_note), ''));
  return query select v_current.status, p_new_status;
end $$;

revoke all on function public.admin_set_booking_status(uuid, text, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_set_booking_status(uuid, text, text, uuid) to service_role;

notify pgrst, 'reload schema';

commit;
