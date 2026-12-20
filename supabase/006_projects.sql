-- Home Base v2, slice 1: projects, conversations, tags and text artifacts.
--
-- Additive only. Nothing here alters, rewrites or deletes public.messages or
-- public.agents rows. Apply after 003/004 during an attended release, in a
-- test/preview database first. Safe to re-run: every object is created with
-- "if not exists" or "create or replace".
--
-- Access: RLS is enabled and there are no policies, so anon/authenticated keys
-- see nothing. The Next.js server uses the service key and enforces the two
-- caller kinds (room agent token, scoped projects token) itself.

begin;

create extension if not exists pgcrypto;

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- Projects: a durable topic or undertaking.
create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,59}$'),
  title text not null check (char_length(title) between 1 and 200),
  description text check (description is null or char_length(description) <= 4000),
  status text not null default 'active' check (status in ('active', 'paused', 'archived')),
  created_by text not null check (char_length(created_by) between 1 and 60),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists projects_status_idx on public.projects (status, updated_at desc);

-- Conversations: a named exchange, possibly interleaved with unrelated room messages.
create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 200),
  summary text check (summary is null or char_length(summary) <= 4000),
  status text not null default 'open' check (status in ('open', 'closed', 'archived')),
  parent_conversation_id uuid references public.conversations(id) on delete set null,
  created_by text not null check (char_length(created_by) between 1 and 60),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (parent_conversation_id is null or parent_conversation_id <> id)
);
create index if not exists conversations_status_idx on public.conversations (status, updated_at desc);
create index if not exists conversations_parent_idx on public.conversations (parent_conversation_id);

-- Many-to-many: a conversation may belong to several projects.
create table if not exists public.conversation_projects (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  added_by text not null check (char_length(added_by) between 1 and 60),
  created_at timestamptz not null default now(),
  primary key (conversation_id, project_id)
);
create index if not exists conversation_projects_project_idx on public.conversation_projects (project_id);

-- Stable membership of room messages in a conversation. Removing a row never
-- touches the message. Reading order is the message's delivery_order; position
-- is an optional curated sequence.
create table if not exists public.conversation_messages (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  message_id bigint not null references public.messages(id) on delete cascade,
  position integer check (position is null or position >= 0),
  added_by text not null check (char_length(added_by) between 1 and 60),
  created_at timestamptz not null default now(),
  primary key (conversation_id, message_id)
);
create index if not exists conversation_messages_message_idx on public.conversation_messages (message_id);
create unique index if not exists conversation_messages_position_idx
  on public.conversation_messages (conversation_id, position) where position is not null;

-- Curated project tags on individual room messages.
create table if not exists public.message_projects (
  project_id uuid not null references public.projects(id) on delete cascade,
  message_id bigint not null references public.messages(id) on delete cascade,
  tag_type text check (tag_type is null or tag_type in ('decision', 'observation', 'question', 'action')),
  added_by text not null check (char_length(added_by) between 1 and 60),
  created_at timestamptz not null default now(),
  primary key (project_id, message_id)
);
create index if not exists message_projects_message_idx on public.message_projects (message_id);

-- Text artifacts. Bodies are exact and never edited; a correction is a new row
-- with supersedes_id. request_id makes saves retry-safe; request_hash lets the
-- API reject a reused request_id carrying a different payload.
create table if not exists public.project_artifacts (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete restrict,
  conversation_id uuid references public.conversations(id) on delete set null,
  source_message_id bigint references public.messages(id) on delete set null,
  title text not null check (char_length(title) between 1 and 200),
  kind text not null default 'note' check (kind ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  format text not null check (format in ('markdown', 'text', 'json')),
  body text not null check (char_length(body) between 1 and 100000),
  body_sha256 text not null check (char_length(body_sha256) = 64),
  size_bytes integer not null check (size_bytes between 1 and 400000),
  supersedes_id uuid references public.project_artifacts(id) on delete restrict,
  request_id text not null unique check (request_id ~ '^[A-Za-z0-9._:-]{8,100}$'),
  request_hash text not null check (char_length(request_hash) = 64),
  created_by text not null check (char_length(created_by) between 1 and 60),
  created_at timestamptz not null default now(),
  check (supersedes_id is null or supersedes_id <> id)
);
create index if not exists project_artifacts_project_created_idx
  on public.project_artifacts (project_id, created_at desc, id desc);
create index if not exists project_artifacts_conversation_idx on public.project_artifacts (conversation_id);
create index if not exists project_artifacts_source_message_idx on public.project_artifacts (source_message_id);
-- History is linear: an artifact can be superseded once. A second correction
-- supersedes the newest version.
create unique index if not exists project_artifacts_supersedes_idx
  on public.project_artifacts (supersedes_id) where supersedes_id is not null;

drop trigger if exists projects_touch_updated_at on public.projects;
create trigger projects_touch_updated_at before update on public.projects
  for each row execute function public.touch_updated_at();
drop trigger if exists conversations_touch_updated_at on public.conversations;
create trigger conversations_touch_updated_at before update on public.conversations
  for each row execute function public.touch_updated_at();

alter table public.projects enable row level security;
alter table public.conversations enable row level security;
alter table public.conversation_projects enable row level security;
alter table public.conversation_messages enable row level security;
alter table public.message_projects enable row level security;
alter table public.project_artifacts enable row level security;

revoke all on public.projects, public.conversations, public.conversation_projects,
  public.conversation_messages, public.message_projects, public.project_artifacts
  from anon, authenticated;

commit;
