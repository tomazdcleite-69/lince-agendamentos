begin;

create schema if not exists schedule_private;
revoke all on schema schedule_private from public, anon, authenticated;
grant usage on schema schedule_private to service_role;

create table public.schedule_change_events (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  operator_user_id uuid not null,
  operation text not null check (operation in ('create', 'move', 'capacity', 'open', 'close')),
  source_session_id uuid,
  destination_session_id uuid,
  old_date date,
  old_time time,
  new_date date,
  new_time time,
  old_capacity integer,
  new_capacity integer,
  old_status text,
  new_status text,
  affected_candidates integer not null default 0 check (affected_candidates >= 0),
  affected_bookings integer not null default 0 check (affected_bookings >= 0),
  reason text not null check (length(trim(reason)) > 0),
  created_at timestamptz not null default now(),
  check (old_capacity is null or old_capacity > 0),
  check (new_capacity is null or new_capacity > 0)
);

-- IDs are snapshots, not foreign keys: deleting a session must not erase audit history.
create table public.schedule_change_booking_impacts (
  event_id uuid not null references public.schedule_change_events(id) on delete restrict,
  booking_id uuid not null,
  booking_type text not null,
  assessment_modality text not null,
  company_name text not null,
  contact_email text not null,
  primary key (event_id, booking_id)
);

create table public.schedule_change_candidate_impacts (
  event_id uuid not null references public.schedule_change_events(id) on delete restrict,
  candidate_id uuid not null,
  booking_id uuid not null,
  previous_session_id uuid,
  next_session_id uuid,
  candidate_status text not null,
  archived_at timestamptz,
  eligible boolean not null,
  action text not null check (action in ('moved', 'preserved')),
  primary key (event_id, candidate_id),
  foreign key (event_id, booking_id)
    references public.schedule_change_booking_impacts(event_id, booking_id) on delete restrict,
  check ((eligible and action = 'moved') or (not eligible and action = 'preserved'))
);

create table public.schedule_internal_alerts (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null unique references public.schedule_change_events(id) on delete restrict,
  read_at timestamptz,
  read_by uuid,
  created_at timestamptz not null default now(),
  check ((read_at is null) = (read_by is null))
);

create table public.schedule_notification_outbox (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.schedule_change_events(id) on delete restrict,
  booking_id uuid not null,
  recipient_email text not null,
  company_name text not null,
  email_subject text not null,
  email_body text not null,
  old_date date not null,
  old_time time not null,
  new_date date not null,
  new_time time not null,
  state text not null default 'pending'
    check (state in ('pending', 'processing', 'retry', 'delivered', 'manual_review')),
  attempts integer not null default 0 check (attempts between 0 and 5),
  next_attempt_at timestamptz not null default now(),
  lease_token uuid,
  leased_until timestamptz,
  provider_message_id text,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  unique (event_id, booking_id),
  foreign key (event_id, booking_id)
    references public.schedule_change_booking_impacts(event_id, booking_id) on delete restrict,
  check ((state = 'processing') = (lease_token is not null and leased_until is not null))
);
create index schedule_notification_due_idx on public.schedule_notification_outbox(next_attempt_at)
  where state in ('pending', 'retry', 'processing');

create function schedule_private.reject_audit_mutation() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  raise exception 'Schedule audit is append-only.' using errcode = '55000';
end $$;

create trigger schedule_events_immutable before update or delete on public.schedule_change_events
  for each row execute function schedule_private.reject_audit_mutation();
create trigger schedule_booking_impacts_immutable before update or delete on public.schedule_change_booking_impacts
  for each row execute function schedule_private.reject_audit_mutation();
create trigger schedule_candidate_impacts_immutable before update or delete on public.schedule_change_candidate_impacts
  for each row execute function schedule_private.reject_audit_mutation();

create function schedule_private.protect_alert_identity() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if row(new.id, new.event_id, new.created_at)
     is distinct from row(old.id, old.event_id, old.created_at) then
    raise exception 'Alert identity is immutable.' using errcode = '55000';
  end if;
  return new;
end $$;
create trigger schedule_alert_identity_immutable before update on public.schedule_internal_alerts
  for each row execute function schedule_private.protect_alert_identity();

create function schedule_private.prepare_notification_payload() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  new.email_subject := 'Alteração de agendamento confirmada - Lince';
  new.email_body := pg_catalog.format(
    'Empresa responsável pelo agendamento: %s%s%sA alteração de data ou horário do serviço solicitado foi confirmada.%s%sData e horário anteriores: %s às %s.%s%sNova data e horário: %s às %s.%s%sEm caso de dúvidas, entre em contato com a equipe da Lince pelos canais habituais.',
    new.company_name, chr(10), chr(10), chr(10), chr(10),
    to_char(new.old_date, 'DD/MM/YYYY'), to_char(new.old_time, 'HH24:MI'),
    chr(10), chr(10), to_char(new.new_date, 'DD/MM/YYYY'),
    to_char(new.new_time, 'HH24:MI'), chr(10), chr(10)
  );
  return new;
end $$;
create trigger schedule_notification_payload before insert on public.schedule_notification_outbox
  for each row execute function schedule_private.prepare_notification_payload();

create function schedule_private.protect_outbox_payload() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if row(new.event_id, new.booking_id, new.recipient_email, new.company_name,
      new.email_subject, new.email_body, new.old_date, new.old_time,
      new.new_date, new.new_time, new.created_at)
     is distinct from
     row(old.event_id, old.booking_id, old.recipient_email, old.company_name,
      old.email_subject, old.email_body, old.old_date, old.old_time,
      old.new_date, old.new_time, old.created_at) then
    raise exception 'Notification payload is immutable.' using errcode = '55000';
  end if;
  return new;
end $$;
create trigger schedule_outbox_payload_immutable before update on public.schedule_notification_outbox
  for each row execute function schedule_private.protect_outbox_payload();

-- A session-less avulso and later session creation must lock the same logical slot.
-- Future mutation RPCs must call this before taking row locks, in a stable date/time order.
create function schedule_private.lock_slot(p_date date, p_time time) returns void
language plpgsql volatile security invoker set search_path = '' as $$
begin
  if p_date is null or p_time is null then
    raise exception 'Schedule slot is required.' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('lince-schedule:' || p_date::text || ':' || p_time::text, 0)
  );
end $$;

create function schedule_private.occupied_spots(p_session_id uuid) returns bigint
language sql stable security invoker set search_path = '' as $$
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

-- Claims use SKIP LOCKED; only a committed outbox row is visible to a worker.
create function public.claim_schedule_notifications(p_limit integer)
returns setof public.schedule_notification_outbox
language plpgsql volatile security invoker set search_path = '' as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'Invalid claim limit.' using errcode = '22023';
  end if;
  update public.schedule_notification_outbox set state = 'manual_review',
    lease_token = null, leased_until = null, last_error = 'Automatic retry window expired.'
  where state in ('pending', 'retry', 'processing')
    and (created_at < now() - interval '20 hours'
      or (state = 'processing' and leased_until < now() and attempts >= 5));
  return query
  with due as (
    select id from public.schedule_notification_outbox
    where (state in ('pending', 'retry') and next_attempt_at <= now())
      or (state = 'processing' and leased_until < now())
    order by created_at, id
    limit p_limit for update skip locked
  )
  update public.schedule_notification_outbox o
  set state = 'processing', attempts = o.attempts + 1,
      lease_token = gen_random_uuid(), leased_until = now() + interval '5 minutes',
      last_error = null
  from due where o.id = due.id and o.attempts < 5
  returning o.*;
end $$;

create function public.finish_schedule_notification(
  p_id uuid, p_lease_token uuid, p_provider_message_id text, p_error text
) returns boolean
language plpgsql volatile security invoker set search_path = '' as $$
declare v_count integer;
begin
  if p_id is null or p_lease_token is null or (p_provider_message_id is null) = (p_error is null) then
    raise exception 'Invalid delivery result.' using errcode = '22023';
  end if;
  update public.schedule_notification_outbox
  set state = case when p_provider_message_id is not null then 'delivered'
    when attempts >= 5 or created_at < now() - interval '20 hours' then 'manual_review'
    else 'retry' end,
    provider_message_id = p_provider_message_id,
    last_error = case when p_error is null then null else left(p_error, 1000) end,
    delivered_at = case when p_provider_message_id is not null then now() else null end,
    next_attempt_at = now() + make_interval(secs => least(3600, 60 * attempts * attempts)),
    lease_token = null, leased_until = null
  where id = p_id and lease_token = p_lease_token and state = 'processing';
  get diagnostics v_count = row_count;
  return v_count = 1;
end $$;

create view public.schedule_internal_alert_overview with (security_invoker = true) as
select a.id, a.event_id, a.read_at, a.read_by, a.created_at,
  e.operator_user_id, e.source_session_id, e.destination_session_id,
  e.old_date, e.old_time, e.new_date, e.new_time,
  e.affected_candidates, e.affected_bookings,
  case when count(o.id) = 0 then 'none'
    when bool_and(o.state = 'delivered') then 'delivered'
    when bool_or(o.state = 'manual_review') then 'manual_review'
    when bool_or(o.state = 'retry') then 'retry'
    else 'pending' end as notification_state
from public.schedule_internal_alerts a
join public.schedule_change_events e on e.id = a.event_id
left join public.schedule_notification_outbox o on o.event_id = e.id
group by a.id, e.id;

alter table public.schedule_change_events enable row level security;
alter table public.schedule_change_booking_impacts enable row level security;
alter table public.schedule_change_candidate_impacts enable row level security;
alter table public.schedule_internal_alerts enable row level security;
alter table public.schedule_notification_outbox enable row level security;
revoke all on public.schedule_change_events, public.schedule_change_booking_impacts,
  public.schedule_change_candidate_impacts, public.schedule_internal_alerts,
  public.schedule_notification_outbox, public.schedule_internal_alert_overview from public, anon, authenticated, service_role;
grant select, insert on public.schedule_change_events, public.schedule_change_booking_impacts,
  public.schedule_change_candidate_impacts to service_role;
grant select, insert, update on public.schedule_internal_alerts, public.schedule_notification_outbox to service_role;
grant select on public.schedule_internal_alert_overview to service_role;
revoke all on function public.claim_schedule_notifications(integer),
  public.finish_schedule_notification(uuid, uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.claim_schedule_notifications(integer),
  public.finish_schedule_notification(uuid, uuid, text, text) to service_role;
revoke all on function schedule_private.reject_audit_mutation(),
  schedule_private.protect_alert_identity(), schedule_private.prepare_notification_payload(),
  schedule_private.protect_outbox_payload(),
  schedule_private.lock_slot(date, time),
  schedule_private.occupied_spots(uuid) from public, anon, authenticated, service_role;
grant execute on function schedule_private.lock_slot(date, time),
  schedule_private.occupied_spots(uuid) to service_role;

commit;
