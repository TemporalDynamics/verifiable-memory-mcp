-- Waitlist for the plans section of the website.
-- Run once in the Supabase SQL editor. It only creates this table and touches no other.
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

commit;
