-- Home Base slice 3: the house (calendars, "now" status, last seen, waker heartbeat).
-- Contract: docs/house-panel-contract.md. Apply after 007, on scratch Postgres first.
-- Additive only: no agent, message or project rows change.
--
-- All time zone math lives here, in Postgres's own tz database:
--   a local wall clock (timestamp) + tz  -> instant:  local at time zone tz
--   weekly repeats add 7 days to the LOCAL clock, then convert, so 10:00 stays 10:00 across DST.
--   spring-forward gap (02:30 that never happens) -> moved forward (03:30 EDT);
--   fall-back overlap (01:30 that happens twice) -> standard time (the later instant).
-- Access: RLS on, no policies; only service_role (the Next.js server) reads, writes and executes.
begin;

create table public.house_events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.agents(id) on delete restrict,
  title text not null check (char_length(btrim(title)) between 1 and 200),
  note text check (note is null or char_length(note) <= 2000),
  start_local timestamp(0) not null check (date_trunc('minute', start_local) = start_local),
  tz text not null default 'America/New_York' check (char_length(tz) between 1 and 64),
  all_day boolean not null default false,
  duration_minutes integer not null default 30 check (duration_minutes between 1 and 10080),
  recurrence text not null default 'none' check (recurrence in ('none', 'weekly')),
  repeat_until date check (repeat_until is null or recurrence = 'weekly'),
  wake_offset_minutes integer check (wake_offset_minutes is null or wake_offset_minutes between 0 and 10080),
  client_request_id text check (client_request_id is null or client_request_id ~ '^[A-Za-z0-9._:-]{8,100}$'),
  request_hash text check (request_hash is null or char_length(request_hash) = 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  cancelled_at timestamptz,
  check (repeat_until is null or repeat_until >= start_local::date),
  check (not all_day or (wake_offset_minutes is null and start_local::time = '00:00' and duration_minutes % 1440 = 0)),
  check ((client_request_id is null) = (request_hash is null)),
  unique (owner_id, client_request_id)
);
create index house_events_owner_idx on public.house_events (owner_id) where cancelled_at is null;

create trigger house_events_touch_updated_at
before update on public.house_events
for each row execute function public.touch_updated_at();

create function public.house_events_check_tz()
returns trigger language plpgsql security invoker
set search_path = pg_catalog, public
as $$
begin
  begin
    perform now() at time zone new.tz;
  exception when others then
    raise exception using errcode = 'PT400', message = 'Unknown time zone.';
  end;
  return new;
end;
$$;
create trigger house_events_check_tz
before insert or update of tz on public.house_events
for each row execute function public.house_events_check_tz();

-- At most 200 active events per owner; the per-owner lock makes the count exact under races.
create function public.house_events_cap()
returns trigger language plpgsql security invoker
set search_path = pg_catalog, public
as $$
begin
  if new.cancelled_at is null and (tg_op = 'INSERT' or old.cancelled_at is not null) then
    perform pg_advisory_xact_lock(261220, hashtext(new.owner_id::text));
    if (select count(*) from public.house_events
        where owner_id = new.owner_id and cancelled_at is null and id <> new.id) >= 200 then
      raise exception using errcode = 'PT409', message = 'A calendar holds at most 200 active events.';
    end if;
  end if;
  return new;
end;
$$;
create trigger house_events_cap
before insert or update of cancelled_at on public.house_events
for each row execute function public.house_events_cap();

create table public.house_presence (
  agent_id uuid primary key references public.agents(id) on delete cascade,
  status_text text check (status_text is null or char_length(status_text) <= 140),
  status_updated_at timestamptz,
  last_seen_at timestamptz,     -- last authenticated house call (throttled to one write per 5 min)
  waker_seen_at timestamptz     -- last /api/house/due call: proves the waker is alive
);

alter table public.house_events enable row level security;
alter table public.house_presence enable row level security;
revoke all on public.house_events, public.house_presence from public, anon, authenticated;
grant select, insert, update on public.house_events, public.house_presence to service_role;

-- ---------- time math ----------

-- Starts of one event's occurrences with starts_at in [p_lo, p_hi). Internal helper; raises on a bad event.
create function public.house_event_starts(ev public.house_events, p_lo timestamptz, p_hi timestamptz)
returns table (starts_at timestamptz, start_local timestamp)
language plpgsql stable security invoker
set search_path = pg_catalog, public
as $$
declare
  first_at timestamptz := ev.start_local at time zone ev.tz;
  n_lo bigint;
  n_hi bigint;
begin
  if ev.recurrence = 'none' then
    if first_at >= p_lo and first_at < p_hi then
      starts_at := first_at;
      start_local := first_at at time zone ev.tz;
      return next;
    end if;
    return;
  end if;
  -- Weekly: candidate n with a day of slack each side for DST; exact filter below.
  n_lo := greatest(0, floor(extract(epoch from (p_lo - first_at - interval '1 day')) / 604800)::bigint);
  n_hi := ceil(extract(epoch from (p_hi - first_at + interval '1 day')) / 604800)::bigint;
  if n_hi < n_lo then return; end if;
  return query
    select o.at, o.at at time zone ev.tz
    from (
      select (ev.start_local + n * interval '7 days') as local_ts,
             (ev.start_local + n * interval '7 days') at time zone ev.tz as at
      from generate_series(n_lo, n_hi) as n
    ) o
    where o.at >= p_lo and o.at < p_hi
      and (ev.repeat_until is null or o.local_ts::date <= ev.repeat_until)
    order by o.at;
end;
$$;

create function public.house_occurrences(p_from timestamptz, p_to timestamptz, p_owner uuid default null)
returns table (event_id uuid, owner_id uuid, starts_at timestamptz, ends_at timestamptz,
  wake_at timestamptz, start_local timestamp, problem text)
language plpgsql stable security invoker
set search_path = pg_catalog, public
as $$
declare
  ev public.house_events;
  rows_out jsonb;
begin
  if p_from is null or p_to is null or p_to <= p_from or p_to - p_from > interval '62 days' then
    raise exception using errcode = 'PT400', message = 'The window must be more than 0 and at most 62 days.';
  end if;
  for ev in
    select e.* from public.house_events e join public.agents a on a.id = e.owner_id
    where e.cancelled_at is null and a.active and (p_owner is null or e.owner_id = p_owner)
    order by e.start_local, e.id
  loop
    begin
      -- Built fully inside the block, so a failing event adds nothing but its problem row.
      select coalesce(jsonb_agg(jsonb_build_object(
          's', s.starts_at,
          'e', case when ev.all_day
                 then (s.start_local + ev.duration_minutes * interval '1 minute') at time zone ev.tz
                 else s.starts_at + ev.duration_minutes * interval '1 minute' end,
          'w', case when ev.wake_offset_minutes is null then null
                 else s.starts_at - ev.wake_offset_minutes * interval '1 minute' end,
          'l', s.start_local) order by s.starts_at), '[]'::jsonb)
        into rows_out
        from public.house_event_starts(ev, p_from - ev.duration_minutes * interval '1 minute' - interval '1 day', p_to) s;
      for starts_at, ends_at, wake_at, start_local in
        select (r->>'s')::timestamptz, (r->>'e')::timestamptz, (r->>'w')::timestamptz, (r->>'l')::timestamp
        from jsonb_array_elements(rows_out) r
      loop
        if starts_at < p_to and ends_at > p_from then
          event_id := ev.id; owner_id := ev.owner_id; problem := null;
          return next;
        end if;
      end loop;
    exception when others then
      event_id := ev.id; owner_id := ev.owner_id;
      starts_at := null; ends_at := null; wake_at := null; start_local := null;
      problem := sqlerrm;
      return next;
    end;
  end loop;
end;
$$;

create function public.house_due(p_owner uuid, p_since timestamptz, p_now timestamptz)
returns table (event_id uuid, occurrence_start timestamptz, wake_at timestamptz, missed integer,
  start_local timestamp, problem text)
language plpgsql stable security invoker
set search_path = pg_catalog, public
as $$
declare
  ev public.house_events;
  latest record;
  fired integer;
begin
  if p_owner is null or p_since is null or p_now is null then
    raise exception using errcode = 'PT400', message = 'owner, since and now are required.';
  end if;
  if p_now - p_since > interval '31 days' then
    raise exception using errcode = 'PT400', message = 'The due window is at most 31 days.';
  end if;
  if p_since >= p_now then return; end if;
  for ev in
    select e.* from public.house_events e
    where e.owner_id = p_owner and e.cancelled_at is null
      and e.wake_offset_minutes is not null and not e.all_day
    order by e.start_local, e.id
  loop
    begin
      -- wake_at = start - offset, offset <= 7 days: starts in (since, now + offset].
      select count(*)::integer, max(w.wake_at) into fired, wake_at
        from (select s.starts_at - ev.wake_offset_minutes * interval '1 minute' as wake_at
              from public.house_event_starts(ev, p_since, p_now + ev.wake_offset_minutes * interval '1 minute' + interval '1 second') s) w
        where w.wake_at > p_since and w.wake_at <= p_now and w.wake_at > ev.updated_at;
      if fired > 0 then
        event_id := ev.id;
        occurrence_start := wake_at + ev.wake_offset_minutes * interval '1 minute';
        start_local := occurrence_start at time zone ev.tz;
        missed := fired - 1;
        problem := null;
        return next;
      end if;
    exception when others then
      event_id := ev.id; occurrence_start := null; wake_at := null; missed := null; start_local := null;
      problem := sqlerrm;
      return next;
    end;
  end loop;
end;
$$;

-- Today's bounds in a time zone (the panel's "today").
create function public.house_local_day(p_tz text, p_at timestamptz default now())
returns table (day_start timestamptz, day_end timestamptz)
language plpgsql stable security invoker
set search_path = pg_catalog, public
as $$
declare
  local_day timestamp;
begin
  begin
    local_day := date_trunc('day', p_at at time zone p_tz);
  exception when others then
    raise exception using errcode = 'PT400', message = 'Unknown time zone.';
  end;
  day_start := local_day at time zone p_tz;
  day_end := (local_day + interval '1 day') at time zone p_tz;
  return next;
end;
$$;

-- Last seen (throttled) and the waker heartbeat (every call).
create function public.house_touch(p_agent uuid, p_kind text)
returns void language plpgsql security invoker
set search_path = pg_catalog, public
as $$
begin
  if p_kind = 'seen' then
    insert into public.house_presence as p (agent_id, last_seen_at) values (p_agent, now())
      on conflict (agent_id) do update set last_seen_at = excluded.last_seen_at
      where p.last_seen_at is null or p.last_seen_at < now() - interval '5 minutes';
  elsif p_kind = 'waker' then
    insert into public.house_presence as p (agent_id, waker_seen_at) values (p_agent, now())
      on conflict (agent_id) do update set waker_seen_at = excluded.waker_seen_at;
  else
    raise exception using errcode = 'PT400', message = 'kind must be seen or waker.';
  end if;
end;
$$;

revoke all on function public.house_events_check_tz() from public, anon, authenticated;
revoke all on function public.house_events_cap() from public, anon, authenticated;
revoke all on function public.house_event_starts(public.house_events, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.house_occurrences(timestamptz, timestamptz, uuid) from public, anon, authenticated;
revoke all on function public.house_due(uuid, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.house_local_day(text, timestamptz) from public, anon, authenticated;
revoke all on function public.house_touch(uuid, text) from public, anon, authenticated;
grant execute on function public.house_events_check_tz() to service_role;
grant execute on function public.house_events_cap() to service_role;
grant execute on function public.house_event_starts(public.house_events, timestamptz, timestamptz) to service_role;
grant execute on function public.house_occurrences(timestamptz, timestamptz, uuid) to service_role;
grant execute on function public.house_due(uuid, timestamptz, timestamptz) to service_role;
grant execute on function public.house_local_day(text, timestamptz) to service_role;
grant execute on function public.house_touch(uuid, text) to service_role;

commit;
