-- Waitlist for the plans section of the website.
-- Run once in the Supabase SQL editor. It creates this table and its limit, and touches no other table.
begin;

create table public.vmmcp_waitlist (
  id         bigint generated always as identity primary key,
  email      text not null check (length(email) <= 254 and email = lower(email) and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  plan       text not null check (plan in ('pro', 'business')),
  use_case   text check (length(use_case) <= 300),
  created_at timestamptz not null default now(),
  unique (email, plan)
);

alter table public.vmmcp_waitlist enable row level security;

-- The website may add a sign-up. It cannot read, change or delete any.
revoke all on public.vmmcp_waitlist from anon, authenticated;
grant insert (email, plan, use_case) on public.vmmcp_waitlist to anon;
create policy "website can add sign-ups" on public.vmmcp_waitlist
  for insert to anon with check (true);

-- At most 100 sign-ups per hour in total, so the form cannot flood the database.
-- It keeps no IP address or other data about the visitor.
create index vmmcp_waitlist_created_at on public.vmmcp_waitlist (created_at);

create function public.vmmcp_waitlist_limit() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (select count(*) from public.vmmcp_waitlist
      where created_at > now() - interval '1 hour') >= 100 then
    raise sqlstate 'PT429' using message = 'too many sign-ups, try again later';
  end if;
  return new;
end $$;
revoke all on function public.vmmcp_waitlist_limit() from public, anon, authenticated;

create trigger vmmcp_waitlist_limit before insert on public.vmmcp_waitlist
  for each row execute function public.vmmcp_waitlist_limit();

commit;
