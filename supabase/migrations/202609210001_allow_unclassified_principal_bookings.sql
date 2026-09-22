begin;

-- Public principal bookings are intentionally unclassified until the internal team reviews them.
create or replace function public.validate_new_booking_fields() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if coalesce(new.booking_type, 'principal') = 'avulso'
    and new.demand is null
    and (tg_op = 'INSERT' or old.demand is not null) then
    raise exception 'Demanda obrigatoria para agendamentos avulsos.';
  end if;
  if coalesce(new.booking_type, 'principal') = 'principal' and
     ((new.assessment_modality = 'presencial' and new.session_id is null) or
      (new.assessment_modality = 'online' and new.session_id is not null)) then
    raise exception 'Sessao incompativel com a modalidade.';
  end if;
  return new;
end $$;

revoke all on function public.validate_new_booking_fields() from public, anon, authenticated;

commit;
