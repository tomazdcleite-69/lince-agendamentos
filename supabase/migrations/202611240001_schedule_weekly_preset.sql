begin;

create table public.schedule_weekly_preset_state (
  id boolean primary key default true check (id),
  enabled boolean not null default false,
  horizon_weeks integer not null default 8 check (horizon_weeks between 1 and 12),
  revision bigint not null default 0,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table public.schedule_weekly_preset_slots (
  weekday integer not null check (weekday between 1 and 7),
  start_time time not null check (start_time < time '24:00'),
  capacity integer not null check (capacity between 1 and 10000),
  status text not null check (status in ('aberta', 'fechada')),
  primary key (weekday, start_time)
);

create table public.schedule_weekly_preset_exceptions (
  excluded_date date primary key,
  reason text not null
);

insert into public.schedule_weekly_preset_state (id) values (true);
insert into public.schedule_weekly_preset_slots (weekday, start_time, capacity, status) values
  (1, '13:30', 15, 'aberta'),
  (3, '08:30', 15, 'aberta'),
  (4, '13:30', 15, 'aberta');
insert into public.schedule_weekly_preset_exceptions (excluded_date, reason) values
  ('2026-12-24', 'Excecao aprovada: sem sessao'),
  ('2026-12-31', 'Excecao aprovada: sem sessao');

alter table public.schedule_weekly_preset_state enable row level security;
alter table public.schedule_weekly_preset_slots enable row level security;
alter table public.schedule_weekly_preset_exceptions enable row level security;
revoke all on public.schedule_weekly_preset_state, public.schedule_weekly_preset_slots,
  public.schedule_weekly_preset_exceptions
  from public, anon, authenticated, service_role;
grant select, update on public.schedule_weekly_preset_state to service_role;
grant select, insert, delete on public.schedule_weekly_preset_slots to service_role;
grant select on public.schedule_weekly_preset_exceptions to service_role;

create function public.admin_save_schedule_weekly_preset(
  p_operator_user_id uuid, p_expected_revision bigint, p_horizon_weeks integer, p_rules jsonb
) returns bigint language plpgsql volatile security invoker set search_path = '' as $$
declare v_state public.schedule_weekly_preset_state%rowtype;
begin
  if p_operator_user_id is null or p_expected_revision is null
      or p_horizon_weeks not between 1 and 12
      or p_rules is null or jsonb_typeof(p_rules) <> 'array' then
    raise exception 'Preset semanal invalido.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rules) not between 1 and 28 then
    raise exception 'Preset semanal invalido.' using errcode = '22023';
  end if;

  select * into strict v_state from public.schedule_weekly_preset_state where id for update;
  if v_state.revision <> p_expected_revision then
    raise exception 'Preset alterado por outro operador.' using errcode = 'P0202';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(p_rules) as r(weekday integer, time text, capacity integer, status text)
    where r.weekday is null or r.weekday not between 1 and 7
      or r.time is null or r.time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      or r.capacity is null or r.capacity not between 1 and 10000
      or r.status is null or r.status not in ('aberta', 'fechada')
  ) then
    raise exception 'Regra semanal invalida.' using errcode = '22023';
  end if;

  delete from public.schedule_weekly_preset_slots;
  insert into public.schedule_weekly_preset_slots (weekday, start_time, capacity, status)
  select r.weekday, r.time::time, r.capacity, r.status
  from jsonb_to_recordset(p_rules) as r(weekday integer, time text, capacity integer, status text);

  update public.schedule_weekly_preset_state
    set enabled = false, horizon_weeks = p_horizon_weeks,
      revision = revision + 1, updated_at = now(), updated_by = p_operator_user_id
    where id returning * into v_state;
  return v_state.revision;
end $$;

create function schedule_private.weekly_preset_candidates(p_today date)
returns table(session_date date, start_time time, capacity integer, status text)
language sql stable security invoker set search_path = '' as $$
  select d.day::date, r.start_time, r.capacity, r.status
  from public.schedule_weekly_preset_state p
  cross join lateral generate_series(p_today, p_today + p.horizon_weeks * 7 - 1,
    interval '1 day') as d(day)
  join public.schedule_weekly_preset_slots r
    on r.weekday = extract(isodow from d.day)::integer
  where not exists (select 1 from public.schedule_weekly_preset_exceptions e
    where e.excluded_date = d.day::date)
$$;

create function public.admin_preview_schedule_weekly_preset() returns jsonb
language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_today date := (now() at time zone 'America/Sao_Paulo')::date;
  v_now time := (now() at time zone 'America/Sao_Paulo')::time;
  v_result jsonb;
begin
  with slots as (
    select c.session_date, c.start_time, c.capacity, c.status,
      s.id as existing_id, s.status as existing_status
    from schedule_private.weekly_preset_candidates(v_today) c
    left join public.test_room_sessions s
      on s.session_date = c.session_date and s.start_time = c.start_time
    where c.session_date > v_today or c.start_time > v_now
  )
  select jsonb_build_object(
    'today', v_today, 'through', v_today + p.horizon_weeks * 7 - 1,
    'revision', p.revision, 'enabled', p.enabled,
    'toCreate', coalesce((select jsonb_agg(jsonb_build_object(
      'date', session_date, 'time', to_char(start_time, 'HH24:MI'),
      'capacity', capacity, 'status', status) order by session_date, start_time)
      from slots where existing_id is null), '[]'::jsonb),
    'existing', coalesce((select jsonb_agg(jsonb_build_object(
      'date', session_date, 'time', to_char(start_time, 'HH24:MI'),
      'status', existing_status) order by session_date, start_time)
      from slots where existing_id is not null), '[]'::jsonb)
  ) into v_result from public.schedule_weekly_preset_state p where p.id;
  return v_result;
end $$;

create function public.admin_generate_schedule_weekly_preset(
  p_operator_user_id uuid, p_expected_revision bigint, p_expected_today date, p_activate boolean
) returns jsonb language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_state public.schedule_weekly_preset_state%rowtype;
  v_today date := (now() at time zone 'America/Sao_Paulo')::date;
  v_now time := (now() at time zone 'America/Sao_Paulo')::time;
  v_slot record;
  v_created integer := 0;
  v_existing integer := 0;
  v_id uuid;
begin
  if p_operator_user_id is null or p_activate is null then
    raise exception 'Geracao semanal invalida.' using errcode = '22023';
  end if;
  select * into strict v_state from public.schedule_weekly_preset_state where id for update;

  if p_activate then
    if p_expected_revision is null or p_expected_today is distinct from v_today
        or p_expected_revision <> v_state.revision then
      raise exception 'Previa desatualizada.' using errcode = 'P0202';
    end if;
  elsif not v_state.enabled then
    return jsonb_build_object('created', 0, 'existing', 0, 'enabled', false);
  end if;

  if not exists (select 1 from public.schedule_weekly_preset_slots) then
    raise exception 'Preset sem regras.' using errcode = '22023';
  end if;

  for v_slot in
    select c.session_date, c.start_time, c.capacity, c.status
    from schedule_private.weekly_preset_candidates(v_today) c
    where c.session_date > v_today or c.start_time > v_now
    order by c.session_date, c.start_time
  loop
    perform schedule_private.lock_slot(v_slot.session_date, v_slot.start_time);
    if exists (select 1 from public.test_room_sessions
        where session_date = v_slot.session_date and start_time = v_slot.start_time) then
      v_existing := v_existing + 1;
      continue;
    end if;

    -- The existing RPC rechecks avulso occupancy under the same slot lock and
    -- records its normal immutable creation event. Any conflict rolls back all slots.
    v_id := public.admin_create_schedule_session(
      gen_random_uuid(), p_operator_user_id, v_slot.session_date, v_slot.start_time,
      v_slot.capacity, v_slot.status,
      case when p_activate then 'Geracao inicial do preset semanal'
        else 'Reposicao automatica do preset semanal' end
    );
    v_created := v_created + 1;
  end loop;

  if p_activate then
    update public.schedule_weekly_preset_state
      set enabled = true, updated_at = now(), updated_by = p_operator_user_id where id;
  end if;
  return jsonb_build_object('created', v_created, 'existing', v_existing,
    'enabled', v_state.enabled or p_activate);
end $$;

-- Cron runs as postgres. Keep the job itself paused until the first generation
-- has been confirmed and the operator separately activates the job.
create function schedule_private.replenish_weekly_preset() returns jsonb
language sql volatile security invoker set search_path = '' as $$
  select public.admin_generate_schedule_weekly_preset(
    '00000000-0000-4000-8000-000000000001'::uuid, null, null, false
  )
$$;

revoke all on function public.admin_save_schedule_weekly_preset(uuid, bigint, integer, jsonb),
  public.admin_preview_schedule_weekly_preset(),
  public.admin_generate_schedule_weekly_preset(uuid, bigint, date, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_save_schedule_weekly_preset(uuid, bigint, integer, jsonb),
  public.admin_preview_schedule_weekly_preset(),
  public.admin_generate_schedule_weekly_preset(uuid, bigint, date, boolean) to service_role;
revoke all on function schedule_private.replenish_weekly_preset()
  from public, anon, authenticated, service_role;
revoke all on function schedule_private.weekly_preset_candidates(date)
  from public, anon, authenticated, service_role;
grant execute on function schedule_private.weekly_preset_candidates(date) to service_role;

do $$
declare v_job_id bigint;
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null then
    v_job_id := cron.schedule('lince-weekly-preset-replenish', '15 3 * * *',
      'select schedule_private.replenish_weekly_preset()');
    perform cron.alter_job(v_job_id, active => false);
  else
    raise notice 'pg_cron indisponivel: registrar o job antes de ativar o preset.';
  end if;
end $$;

commit;
