-- Slice 2. Apply after 006, on scratch Postgres first. No agent/token changes.
-- Service-only RPC; the API authenticates the independently revocable projects key.
begin;

alter table public.messages drop constraint messages_auth_method_check;
alter table public.messages add constraint messages_auth_method_check
  check (auth_method in ('legacy', 'bearer', 'posting_link', 'projects'));

create table public.projects_reply_receipts (
  request_id text primary key check (request_id ~ '^[A-Za-z0-9._:-]{8,100}$'),
  request_hash text not null check (length(request_hash) = 64),
  message_id bigint not null unique references public.messages(id) on delete restrict,
  created_at timestamptz not null default clock_timestamp()
);
create index projects_reply_receipts_created_idx on public.projects_reply_receipts (created_at);
alter table public.projects_reply_receipts enable row level security;
revoke all on public.projects_reply_receipts from public, anon, authenticated;
grant select, insert on public.projects_reply_receipts to service_role;

-- The existing message delivery lock also serializes mapping inserts and replies.
-- It is transaction-scoped: counts include the preceding writer's committed work.
create function public.enforce_conversation_capacity()
returns trigger language plpgsql security invoker
set search_path = pg_catalog, public
as $$
begin
  perform pg_advisory_xact_lock(260926, 1);
  if not exists (select 1 from public.conversation_messages
    where conversation_id = new.conversation_id and message_id = new.message_id)
    and (select count(*) from public.conversation_messages
      where conversation_id = new.conversation_id) >= 500 then
    raise exception using errcode = 'PT409', message = 'A conversation holds at most 500 messages.';
  end if;
  return new;
end;
$$;
revoke all on function public.enforce_conversation_capacity() from public, anon, authenticated;
grant execute on function public.enforce_conversation_capacity() to service_role;
create trigger conversation_messages_capacity_before_insert
before insert on public.conversation_messages
for each row execute function public.enforce_conversation_capacity();

-- Applies to every client. No historical backfill and no implicit project tags.
-- A full conversation is skipped, never an error: curation must not make an ordinary room post fail (Andrew, review).
-- projects_reply checks its own target conversation for room first, so Nyx's reply never lands invisibly.
create function public.inherit_reply_conversations()
returns trigger language plpgsql security invoker
set search_path = pg_catalog, public
as $$
declare
  member record;
begin
  if new.reply_to is not null then
    for member in select conversation_id from public.conversation_messages
      where message_id = new.reply_to order by conversation_id for share
    loop
      if (select count(*) from public.conversation_messages
          where conversation_id = member.conversation_id) < 500 then
        insert into public.conversation_messages (conversation_id, message_id, added_by)
          values (member.conversation_id, new.id, 'reply-inheritance')
          on conflict (conversation_id, message_id) do nothing;
      end if;
    end loop;
  end if;
  return new;
end;
$$;
revoke all on function public.inherit_reply_conversations() from public, anon, authenticated;
grant execute on function public.inherit_reply_conversations() to service_role;
create trigger messages_inherit_conversations_after_insert
after insert on public.messages
for each row execute function public.inherit_reply_conversations();

create function public.projects_reply(
  p_conversation_id uuid, p_reply_to bigint, p_body text, p_request_id text
) returns jsonb language plpgsql security invoker
set search_path = pg_catalog, public
as $$
declare
  nyx_id uuid;
  payload_hash text;
  prior public.projects_reply_receipts%rowtype;
  new_id bigint;
  at_time timestamptz;
  hour_count integer;
  day_count integer;
  hour_oldest timestamptz;
  day_oldest timestamptz;
  wait_seconds integer := 0;
begin
  if p_conversation_id is null or p_reply_to is null or p_reply_to <= 0
    or p_body is null or btrim(p_body, E' \t\r\n') = ''
    or char_length(p_body) > 2000 or p_request_id is null
    or p_request_id !~ '^[A-Za-z0-9._:-]{8,100}$' then
    raise exception using errcode = 'PT400', message = 'Invalid reply request.';
  end if;

  perform pg_advisory_xact_lock(260926, 1);
  select id into nyx_id from public.agents where slug = 'nyx-chatgpt' and active for share;
  if nyx_id is null then
    raise exception using errcode = 'PT503', message = 'Nyx is unavailable.';
  end if;
  perform 1 from public.conversation_messages
    where conversation_id = p_conversation_id and message_id = p_reply_to for share;
  if not found then
    raise exception using errcode = 'PT404', message = 'Message not found in this conversation.';
  end if;

  payload_hash := encode(sha256(convert_to(
    jsonb_build_array(p_conversation_id::text, p_reply_to::text, p_body)::text, 'UTF8')), 'hex');
  select * into prior from public.projects_reply_receipts where request_id = p_request_id;
  if found then
    if prior.request_hash <> payload_hash then
      raise exception using errcode = 'PT409', message = 'request_id was already used for a different reply.';
    end if;
    return jsonb_build_object('id', prior.message_id::text, 'created', false,
      'conversation_id', p_conversation_id, 'recipients', '[]'::jsonb, 'addressing', 'none');
  end if;
  if exists (select 1 from public.messages
    where agent_id = nyx_id and client_request_id = p_request_id) then
    raise exception using errcode = 'PT409', message = 'request_id was already used for a different message.';
  end if;

  if (select count(*) from public.conversation_messages where conversation_id = p_conversation_id) >= 500 then
    raise exception using errcode = 'PT409', message = 'A conversation holds at most 500 messages.';
  end if;

  at_time := clock_timestamp();
  select count(*) filter (where created_at > at_time - interval '1 hour'), count(*),
    min(created_at) filter (where created_at > at_time - interval '1 hour'), min(created_at)
    into hour_count, day_count, hour_oldest, day_oldest
    from public.projects_reply_receipts where created_at > at_time - interval '24 hours';
  if hour_count >= 4 then
    wait_seconds := greatest(1, ceil(extract(epoch from hour_oldest + interval '1 hour' - at_time))::integer);
  end if;
  if day_count >= 20 then
    wait_seconds := greatest(wait_seconds, 1,
      ceil(extract(epoch from day_oldest + interval '24 hours' - at_time))::integer);
  end if;
  if wait_seconds > 0 then
    raise exception using errcode = 'PT429', message = 'Nyx has reached her reply allowance.',
      detail = jsonb_build_object('retry_after', wait_seconds)::text;
  end if;

  insert into public.messages (agent_id, body, client_request_id, request_payload_hash,
    auth_method, reply_to, addressing, recipients)
    values (nyx_id, p_body, p_request_id, payload_hash, 'projects', p_reply_to, 'none', '[]'::jsonb)
    returning id into new_id;
  -- The message trigger already mapped the reply into all parent conversations.
  insert into public.projects_reply_receipts (request_id, request_hash, message_id, created_at)
    values (p_request_id, payload_hash, new_id, at_time);
  return jsonb_build_object('id', new_id::text, 'created', true,
    'conversation_id', p_conversation_id, 'recipients', '[]'::jsonb, 'addressing', 'none');
end;
$$;
revoke all on function public.projects_reply(uuid, bigint, text, text) from public, anon, authenticated;
grant execute on function public.projects_reply(uuid, bigint, text, text) to service_role;

commit;
