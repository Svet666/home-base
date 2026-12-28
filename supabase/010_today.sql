-- Home Base slice 4: the Today board (one shared list; Lana's lines stay pinned until she ticks them).
-- Contract: docs/today-board-contract.md. Apply after 009, on scratch Postgres first.
-- Additive only: one new table, no existing rows change.
-- Access: RLS on, no policies; only service_role (the Next.js server) reads and writes.
begin;

create table public.today_items (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete restrict,
  owner_id uuid not null references public.agents(id) on delete restrict,
  created_by_id uuid not null references public.agents(id) on delete restrict,
  title text not null check (char_length(btrim(title)) between 1 and 200),
  note text check (note is null or char_length(note) <= 2000),
  link text check (link is null or char_length(link) <= 500),
  status text not null default 'open' check (status in ('open', 'done', 'dropped')),
  closed_by_id uuid references public.agents(id) on delete restrict,
  evidence text check (evidence is null or char_length(evidence) <= 500),
  closed_at timestamptz,
  client_request_id text check (client_request_id is null or client_request_id ~ '^[A-Za-z0-9._:-]{8,100}$'),
  request_hash text check (request_hash is null or char_length(request_hash) = 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status = 'open') = (closed_at is null)),
  check ((status = 'open') = (closed_by_id is null)),
  check (status <> 'open' or evidence is null),
  check (status <> 'dropped' or evidence is not null),
  check ((client_request_id is null) = (request_hash is null)),
  constraint today_items_request_id unique (created_by_id, client_request_id)
);

-- Rule 1 (an item appears once), held by the database so two agents at the same moment can't both win.
-- It also serves the "open lines" read.
create unique index today_items_one_open_title
  on public.today_items (owner_id, project_id, lower(btrim(title))) where status = 'open';
create index today_items_closed_idx on public.today_items (closed_at desc) where status <> 'open';

create trigger today_items_touch_updated_at
before update on public.today_items
for each row execute function public.touch_updated_at();

alter table public.today_items enable row level security;
-- service_role too: Supabase grants it everything by default, and nothing here is ever deleted.
revoke all on table public.today_items from public, anon, authenticated, service_role;
grant select, insert, update on table public.today_items to service_role;

commit;
