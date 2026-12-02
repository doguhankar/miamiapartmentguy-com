create table if not exists public.start_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  session_id text not null,
  event text not null,
  source text,
  props jsonb not null default '{}'::jsonb,
  device text,
  referrer text
);
create index if not exists start_events_created_idx on public.start_events (created_at desc);
create index if not exists start_events_event_idx on public.start_events (event, created_at desc);
alter table public.start_events enable row level security;
