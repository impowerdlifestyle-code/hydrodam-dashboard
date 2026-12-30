-- Two-way calendar sync with GHL.
--
-- The link lives in its own table rather than on visits, so the main snapshot
-- never selects it: if this file is not applied yet, only the sync fails, not
-- every page and customer portal.
--
-- synced_* is what both sides agreed on last time. Whichever side differs from
-- it is the side that changed.

create table if not exists ghl_visit_links (
  visit_id       uuid primary key references visits(id) on delete cascade,
  appointment_id text not null unique,
  calendar_id    text not null,
  synced_start   timestamptz not null,
  synced_end     timestamptz not null,
  synced_state   text not null check (synced_state in ('active','cancelled','no_show','completed')),
  updated_at     timestamptz not null default now()
);

-- One run at a time, or two overlapping runs could each create the same booking.
create table if not exists ghl_calendar_lock (
  id           boolean primary key default true check (id),
  locked_until timestamptz not null default now()
);
insert into ghl_calendar_lock (id) values (true) on conflict do nothing;

-- Takes the lock for p_seconds and says whether it was free.
create or replace function public.api_ghl_calendar_lock(p_seconds integer) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update ghl_calendar_lock set locked_until = now() + make_interval(secs => p_seconds)
   where id and locked_until <= now();
  return found;
end $$;

create or replace function public.api_ghl_calendar_unlock() returns void
language sql security definer set search_path = public, pg_temp as $$
  update ghl_calendar_lock set locked_until = now() where id;
$$;

alter table public.ghl_visit_links enable row level security;
alter table public.ghl_visit_links force row level security;
alter table public.ghl_calendar_lock enable row level security;
alter table public.ghl_calendar_lock force row level security;
revoke all on public.ghl_visit_links, public.ghl_calendar_lock from anon, authenticated;
grant select, insert, update, delete on public.ghl_visit_links, public.ghl_calendar_lock to service_role;
revoke all on function public.api_ghl_calendar_lock(integer), public.api_ghl_calendar_unlock() from public, anon, authenticated;
grant execute on function public.api_ghl_calendar_lock(integer), public.api_ghl_calendar_unlock() to service_role;

notify pgrst, 'reload schema';
