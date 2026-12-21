-- Home Base final review (2026-12-20). Apply after 008, on scratch Postgres first.
-- Additive, one transaction: replaces three functions and one trigger; no table, agent,
-- message, mapping or event row changes.
--
-- 1. Reply inheritance is narrowed. A new room reply joins its parent's conversations ONLY
--    when that immediate parent was posted through the side door (auth_method = 'projects',
--    i.e. a reply to Nyx herself). Anything else reaches Nyx's projects key only when a
--    person tags or maps it. A full conversation is still skipped, never an error.
-- 2. projects_reply maps Nyx's reply into the conversation she replied in, explicitly
--    (inheritance no longer does it for her when the parent is someone else's message).
--    Its own full target still refuses with PT409, as before.
-- 3. The 200-event calendar cap counts only events that can still occur: a one-off whose
--    start is still ahead, a weekly whose repeat_until is null or not passed (local date).
begin;

-- ---------- 1. reply inheritance: only replies to Nyx ----------

create or replace function public.inherit_reply_conversations()
returns trigger language plpgsql security invoker
set search_path = pg_catalog, public
as $$
declare
  member record;
begin
  if new.reply_to is null then
    return new;
  end if;
  -- Only a reply to a side-door message is shared with the side door automatically.
  if not exists (select 1 from public.messages
      where id = new.reply_to and auth_method = 'projects') then
    return new;
  end if;
  for member in select conversation_id from public.conversation_messages
    where message_id = new.reply_to order by conversation_id for share
  loop
    -- A full conversation is skipped, never an error: curation must not make a room post fail.
    if (select count(*) from public.conversation_messages
        where conversation_id = member.conversation_id) < 500 then
      insert into public.conversation_messages (conversation_id, message_id, added_by)
        values (member.conversation_id, new.id, 'reply-inheritance')
        on conflict (conversation_id, message_id) do nothing;
    end if;
  end loop;
  return new;
end;
$$;
revoke all on function public.inherit_reply_conversations() from public, anon, authenticated;
grant execute on function public.inherit_reply_conversations() to service_role;

-- ---------- 2. Nyx's reply lands in the conversation she replied in ----------

create or replace function public.projects_reply(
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

  -- Nyx's own target refuses when full, so her reply never lands invisibly.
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
  -- Inheritance only follows replies to side-door messages, so map the target explicitly.
  -- (When the parent is Nyx's own message the trigger may already have mapped it.)
  insert into public.conversation_messages (conversation_id, message_id, added_by)
    values (p_conversation_id, new_id, 'projects-reply')
    on conflict (conversation_id, message_id) do nothing;
  insert into public.projects_reply_receipts (request_id, request_hash, message_id, created_at)
    values (p_request_id, payload_hash, new_id, at_time);
  return jsonb_build_object('id', new_id::text, 'created', true,
    'conversation_id', p_conversation_id, 'recipients', '[]'::jsonb, 'addressing', 'none');
end;
$$;
revoke all on function public.projects_reply(uuid, bigint, text, text) from public, anon, authenticated;
grant execute on function public.projects_reply(uuid, bigint, text, text) to service_role;

-- ---------- 3. the calendar cap counts only events that can still occur ----------

-- True when the event is not cancelled and can still occur at p_at:
-- a one-off whose start (in its own tz) is still ahead, or a weekly whose repeat_until
-- is null or not before today's local date. An unreadable tz counts (the tz check rejects it).
create function public.house_event_live(ev public.house_events, p_at timestamptz default now())
returns boolean language plpgsql stable security invoker
set search_path = pg_catalog, public
as $$
begin
  if ev.cancelled_at is not null then
    return false;
  end if;
  if ev.recurrence = 'weekly' then
    return ev.repeat_until is null or ev.repeat_until >= (p_at at time zone ev.tz)::date;
  end if;
  return (ev.start_local at time zone ev.tz) > p_at;
exception when others then
  return true;
end;
$$;

-- At most 200 events that can still occur, per owner; the per-owner lock keeps the count exact.
-- Checked when a row becomes live: insert, un-cancel, or an edit that moves it back into the future.
create or replace function public.house_events_cap()
returns trigger language plpgsql security invoker
set search_path = pg_catalog, public
as $$
begin
  if public.house_event_live(new) and (tg_op = 'INSERT' or not public.house_event_live(old)) then
    perform pg_advisory_xact_lock(261220, hashtext(new.owner_id::text));
    if (select count(*) from public.house_events e
        where e.owner_id = new.owner_id and e.cancelled_at is null and e.id <> new.id
          and public.house_event_live(e)) >= 200 then
      raise exception using errcode = 'PT409', message = 'A calendar holds at most 200 upcoming events.';
    end if;
  end if;
  return new;
end;
$$;
drop trigger house_events_cap on public.house_events;
create trigger house_events_cap
before insert or update of cancelled_at, start_local, tz, recurrence, repeat_until on public.house_events
for each row execute function public.house_events_cap();

revoke all on function public.house_event_live(public.house_events, timestamptz) from public, anon, authenticated;
grant execute on function public.house_event_live(public.house_events, timestamptz) to service_role;
revoke all on function public.house_events_cap() from public, anon, authenticated;
grant execute on function public.house_events_cap() to service_role;

commit;
