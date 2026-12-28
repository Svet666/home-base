// House API handlers (Home Base slice 3): calendars, "now" status, last seen, the panel.
// Contract: docs/house-panel-contract.md.
//
// Who: room agents (and Lana) with agent_id + bearer token. The scoped projects credential
// gets 403 everywhere. Everyone reads every calendar; only the owner writes their own.
// Time zones: all expansion and DST math is in Postgres (supabase/008_house.sql);
// this file only validates input, joins rows and shapes JSON.
//
// Last seen: every house route except /due records "seen" through house_touch, at most once
// per agent per 5 minutes per server instance (in-memory map), and the SQL itself ignores a
// second write inside 5 minutes. /due records the waker heartbeat instead. Room posts are not
// written anywhere: the panel reads the newest message per agent. So reads cost at most one
// small upsert per agent per 5 minutes.
import {
  HttpError, authenticate, db, json, onlyFields, rateLimit, readBody, respond, rest, select, sha256, slug, uuid,
  type Caller, type Db,
} from "@/lib/projects/core";
import {
  DAY_MS, EVENT_INPUT_FIELDS, MAX_ACTIVE_EVENTS, canStillOccur, eventFields, instant, requestId, status, timeZone,
  type EventFields,
} from "@/lib/house/validate";

type Params = Record<string, string>;
type Handler = (request: Request, params: Params) => Promise<Response>;
type AgentCaller = Extract<Caller, { kind: "agent" }>;
type AgentRow = { id: string; slug: string; handle: string; display_name: string };

const SEEN_EVERY_MS = 5 * 60_000;
const MAX_WINDOW_MS = 62 * DAY_MS;
const DUE_WINDOW_MS = 30 * DAY_MS;
const FUTURE_SLACK_MS = 120_000;
const MAX_OCCURRENCES = 500;
const POST_PREVIEW = 280;

const EVENT_COLUMNS = "id,owner_id,title,note,start_local,tz,all_day,duration_minutes,recurrence,repeat_until,wake_offset_minutes,request_hash,created_at,updated_at,cancelled_at";
const EVENT_SELECT = `${EVENT_COLUMNS},owner:agents(slug,handle,display_name)`;

const touched = new Map<string, number>();

/** Tests only: forget the in-memory last-seen throttle. */
export function resetHouseState() {
  touched.clear();
}

const iso = (value: string | Date | null | undefined) => value ? new Date(value).toISOString() : null;
const ms = (value: string | Date) => new Date(value).getTime();

export async function rpc(d: Db, name: string, args: Record<string, unknown>): Promise<any[]> {
  const result = await rest(d, `rpc/${name}`, { method: "POST", body: args });
  if (!result.ok) {
    const code = result.data?.code;
    const message = typeof result.data?.message === "string" ? result.data.message : "Invalid request.";
    if (code === "PT400") throw new HttpError(400, message);
    if (code === "PT409") throw new HttpError(409, message);
    throw new HttpError(503, "Home Base could not read the house.");
  }
  return Array.isArray(result.data) ? result.data : result.data === null ? [] : [result.data];
}

async function touch(d: Db, agent: string, kind: "seen" | "waker", now = Date.now()) {
  if (kind === "seen") {
    const last = touched.get(agent);
    if (last !== undefined && now - last < SEEN_EVERY_MS) return;
    touched.set(agent, now);
  }
  try {
    const result = await rest(d, "rpc/house_touch", { method: "POST", body: { p_agent: agent, p_kind: kind } });
    if (!result.ok && kind === "seen") touched.delete(agent);
  } catch {
    // Presence is a courtesy; it never fails the request.
    if (kind === "seen") touched.delete(agent);
  }
}

export function route(kind: "read" | "write", presence: "seen" | "waker",
  run: (request: Request, params: Params, caller: AgentCaller, d: Db, body: Record<string, unknown>) => Promise<Response>): Handler {
  return (request, params) => respond(async () => {
    const d = db();
    const body = kind === "write" ? await readBody(request) : {};
    const caller = await authenticate(request, d, body);
    if (caller.kind !== "agent") throw new HttpError(403, "The projects credential has no house access.");
    rateLimit(caller, kind);
    await touch(d, caller.agentUuid, presence);
    return run(request, params, caller, d, body);
  });
}

// ---------- shapes ----------

const publicAgent = (agent: AgentRow) => ({ slug: agent.slug, handle: agent.handle, display_name: agent.display_name });

const localText = (value: string, allDay: boolean) => String(value).slice(0, allDay ? 10 : 16);

function toEvent(row: any) {
  return {
    id: row.id,
    owner: row.owner ? publicAgent(row.owner) : null,
    title: row.title,
    note: row.note,
    start: localText(row.start_local, row.all_day),
    tz: row.tz,
    all_day: row.all_day,
    duration_minutes: row.duration_minutes,
    recurrence: row.recurrence,
    repeat_until: row.repeat_until,
    wake_offset_minutes: row.wake_offset_minutes,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

function baseFromRow(row: any): EventFields {
  return {
    title: row.title, note: row.note, start_local: `${String(row.start_local).slice(0, 16)}:00`, tz: row.tz,
    all_day: row.all_day, duration_minutes: row.duration_minutes, recurrence: row.recurrence,
    repeat_until: row.repeat_until, wake_offset_minutes: row.wake_offset_minutes,
  };
}

function toOccurrence(row: any, event: any, owner: AgentRow | undefined) {
  return {
    event_id: row.event_id,
    owner_slug: owner?.slug ?? null,
    owner_handle: owner?.handle ?? null,
    owner_name: owner?.display_name ?? null,
    title: event.title,
    note: event.note,
    starts_at: iso(row.starts_at),
    ends_at: iso(row.ends_at),
    start_local: localText(row.start_local, event.all_day),
    tz: event.tz,
    all_day: event.all_day,
    recurrence: event.recurrence,
    wakes: row.wake_at !== null && row.wake_at !== undefined,
    wake_at: iso(row.wake_at),
  };
}

const byStart = (a: { starts_at: string | null; title: string }, b: { starts_at: string | null; title: string }) =>
  String(a.starts_at).localeCompare(String(b.starts_at)) || a.title.localeCompare(b.title);

// ---------- lookups ----------

async function activeAgents(d: Db): Promise<AgentRow[]> {
  return select(d, "agents", new URLSearchParams({
    active: "is.true", select: "id,slug,handle,display_name", order: "display_name.asc,slug.asc",
  }));
}

async function eventsByIds(d: Db, ids: string[]): Promise<Map<string, any>> {
  const unique = [...new Set(ids)];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += 100) chunks.push(unique.slice(i, i + 100));
  const rows = (await Promise.all(chunks.map((chunk) => select(d, "house_events", new URLSearchParams({
    id: `in.(${chunk.join(",")})`, select: EVENT_COLUMNS,
  }))))).flat();
  return new Map(rows.map((row) => [row.id, row]));
}

async function eventById(d: Db, id: string) {
  const rows = await select(d, "house_events", new URLSearchParams({ id: `eq.${id}`, select: EVENT_SELECT, limit: "1" }));
  return rows[0] ?? null;
}

/** Occurrences joined with their events and owners; problem rows split out. */
async function expand(d: Db, from: Date, to: Date, owner: string | null, agents: AgentRow[]) {
  const rows = await rpc(d, "house_occurrences", { p_from: from.toISOString(), p_to: to.toISOString(), p_owner: owner });
  const good = rows.filter((row) => !row.problem);
  const events = await eventsByIds(d, good.map((row) => row.event_id));
  const owners = new Map(agents.map((agent) => [agent.id, agent]));
  const occurrences = good
    .filter((row) => events.has(row.event_id))
    .map((row) => ({ owner_id: row.owner_id as string, ...toOccurrence(row, events.get(row.event_id), owners.get(row.owner_id)) }))
    .sort(byStart);
  const problems = rows.filter((row) => row.problem).map((row) => ({
    event_id: row.event_id, owner_id: row.owner_id as string, owner_slug: owners.get(row.owner_id)?.slug ?? null, error: String(row.problem),
  }));
  return { occurrences, problems };
}

const strip = <T extends { owner_id: string }>(item: T) => {
  const { owner_id: _owner, ...rest } = item;
  return rest;
};

// ---------- calendars ----------

export const calendars = route("read", "seen", async (request, _params, _caller, d) => {
  const query = new URL(request.url).searchParams;
  const from = instant(query.get("from"), "from") ?? new Date();
  const to = instant(query.get("to"), "to") ?? new Date(from.getTime() + 7 * DAY_MS);
  if (to.getTime() <= from.getTime() || to.getTime() - from.getTime() > MAX_WINDOW_MS) {
    throw new HttpError(400, "to must be after from, at most 62 days later.");
  }
  let agents = await activeAgents(d);
  let owner: string | null = null;
  if (query.get("agent")) {
    const wanted = slug(query.get("agent"), "agent");
    agents = agents.filter((agent) => agent.slug === wanted);
    if (!agents[0]) throw new HttpError(404, "Agent not found.");
    owner = agents[0].id;
  }
  const { occurrences, problems } = await expand(d, from, to, owner, agents);
  return json({
    from: from.toISOString(), to: to.toISOString(),
    agents: agents.map(publicAgent),
    occurrences: occurrences.slice(0, MAX_OCCURRENCES).map(strip),
    truncated: occurrences.length > MAX_OCCURRENCES,
    problems: problems.map(({ event_id, owner_slug, error }) => ({ event_id, owner_slug, error })),
  });
});

// ---------- my events ----------

export const listEvents = route("read", "seen", async (_request, _params, caller, d) => {
  const rows = await select(d, "house_events", new URLSearchParams({
    owner_id: `eq.${caller.agentUuid}`, cancelled_at: "is.null", select: EVENT_SELECT, order: "start_local.asc,id.asc",
  }));
  return json({ events: rows.map(toEvent) });
});

function dbFailure(result: { status: number; data: any }): never {
  const code = result.data?.code;
  if (code === "PT400") throw new HttpError(400, result.data.message || "Invalid event.");
  if (code === "PT409") throw new HttpError(409, result.data.message || "Too many upcoming events.");
  if (code === "23514" || code === "22007" || code === "22008") throw new HttpError(400, "The event breaks a calendar rule.");
  throw new HttpError(503, "Home Base could not save the event.");
}

async function priorRequest(d: Db, owner: string, clientRequestId: string) {
  const rows = await select(d, "house_events", new URLSearchParams({
    owner_id: `eq.${owner}`, client_request_id: `eq.${clientRequestId}`, select: EVENT_SELECT, limit: "1",
  }));
  return rows[0] ?? null;
}

function replay(prior: any, hash: string) {
  if (prior.request_hash !== hash) throw new HttpError(409, "client_request_id was already used for a different event.");
  return json({ event: toEvent(prior), created: false }, 200);
}

export const createEvent = route("write", "seen", async (_request, _params, caller, d, body) => {
  onlyFields(body, [...EVENT_INPUT_FIELDS, "client_request_id"]);
  const fields = eventFields(body, null);
  const clientRequestId = requestId(body.client_request_id);
  const hash = clientRequestId ? sha256(JSON.stringify(fields)) : null;
  if (clientRequestId && hash) {
    const prior = await priorRequest(d, caller.agentUuid, clientRequestId);
    if (prior) return replay(prior, hash);
  }
  // Only events that can still occur count (the database trigger in 009 has the same rule and the final say).
  const active = await select(d, "house_events", new URLSearchParams({
    owner_id: `eq.${caller.agentUuid}`, cancelled_at: "is.null", select: "id,start_local,tz,recurrence,repeat_until",
  }));
  const now = new Date();
  if (active.filter((row) => canStillOccur(row, now)).length >= MAX_ACTIVE_EVENTS) {
    throw new HttpError(409, "A calendar holds at most 200 upcoming events.");
  }

  const result = await rest(d, `house_events?select=${encodeURIComponent(EVENT_SELECT)}`, {
    method: "POST", prefer: "return=representation",
    body: { ...fields, owner_id: caller.agentUuid, client_request_id: clientRequestId, request_hash: hash },
  });
  if (!result.ok) {
    if (result.data?.code === "23505" && clientRequestId && hash) {
      const prior = await priorRequest(d, caller.agentUuid, clientRequestId);
      if (prior) return replay(prior, hash);
    }
    dbFailure(result);
  }
  const row = Array.isArray(result.data) ? result.data[0] : result.data;
  return json({ event: toEvent(row), created: true }, 201);
});

async function ownEvent(d: Db, caller: AgentCaller, params: Params) {
  const id = uuid(params.id, "event ID");
  const row = await eventById(d, id);
  if (!row || (row.cancelled_at && row.owner_id !== caller.agentUuid)) throw new HttpError(404, "Event not found.");
  if (row.owner_id !== caller.agentUuid) throw new HttpError(403, "Only the owner can change this event.");
  return row;
}

export const updateEvent = route("write", "seen", async (_request, params, caller, d, body) => {
  onlyFields(body, EVENT_INPUT_FIELDS);
  const row = await ownEvent(d, caller, params);
  if (row.cancelled_at) throw new HttpError(404, "Event not found.");
  if (!Object.keys(body).some((key) => key !== "agent_id")) throw new HttpError(400, "Nothing to change.");
  const fields = eventFields(body, baseFromRow(row));
  const result = await rest(d, `house_events?${new URLSearchParams({
    id: `eq.${row.id}`, owner_id: `eq.${caller.agentUuid}`, cancelled_at: "is.null", select: EVENT_SELECT,
  })}`, { method: "PATCH", prefer: "return=representation", body: fields });
  if (!result.ok) dbFailure(result);
  const updated = Array.isArray(result.data) ? result.data[0] : null;
  if (!updated) throw new HttpError(404, "Event not found.");
  return json({ event: toEvent(updated) });
});

export const cancelEvent = route("write", "seen", async (_request, params, caller, d) => {
  const row = await ownEvent(d, caller, params);
  if (!row.cancelled_at) {
    const result = await rest(d, `house_events?${new URLSearchParams({
      id: `eq.${row.id}`, owner_id: `eq.${caller.agentUuid}`, cancelled_at: "is.null",
    })}`, { method: "PATCH", prefer: "return=minimal", body: { cancelled_at: new Date().toISOString() } });
    if (!result.ok) dbFailure(result);
  }
  return json({ id: row.id, cancelled: true });
});

// ---------- due (the waker) ----------

export const due = route("read", "waker", async (request, _params, caller, d) => {
  const query = new URL(request.url).searchParams;
  const sinceAt = instant(query.get("since"), "since");
  if (!sinceAt) throw new HttpError(400, "since is required.");
  const serverNow = Date.now();
  const now = instant(query.get("now"), "now") ?? new Date(serverNow);
  if (now.getTime() > serverNow + FUTURE_SLACK_MS) throw new HttpError(400, "now cannot be in the future.");
  let since = sinceAt;
  let clamped = false;
  if (now.getTime() - since.getTime() > DUE_WINDOW_MS) {
    since = new Date(now.getTime() - DUE_WINDOW_MS);
    clamped = true;
  }
  const answer = { since: since.toISOString(), now: now.toISOString(), clamped };
  if (since.getTime() >= now.getTime()) return json({ ...answer, due: [], problems: [] });

  const rows = await rpc(d, "house_due", { p_owner: caller.agentUuid, p_since: answer.since, p_now: answer.now });
  const good = rows.filter((row) => !row.problem);
  const events = await eventsByIds(d, good.map((row) => row.event_id));
  const dueList = good.filter((row) => events.has(row.event_id)).map((row) => {
    const event = events.get(row.event_id);
    return {
      event_id: row.event_id, title: event.title, note: event.note,
      occurrence_start: iso(row.occurrence_start), start_local: localText(row.start_local, false), tz: event.tz,
      wake_at: iso(row.wake_at), missed: Number(row.missed) || 0,
    };
  }).sort((a, b) => String(a.wake_at).localeCompare(String(b.wake_at)));
  const problems = rows.filter((row) => row.problem).map((row) => ({ event_id: row.event_id, error: String(row.problem) }));
  return json({ ...answer, due: dueList, problems });
});

// ---------- status ----------

export const setStatus = route("write", "seen", async (_request, _params, caller, d, body) => {
  onlyFields(body, ["now"]);
  const value = status(body.now);
  const updatedAt = new Date().toISOString();
  const result = await rest(d, "house_presence?on_conflict=agent_id", {
    method: "POST", prefer: "resolution=merge-duplicates,return=minimal",
    body: { agent_id: caller.agentUuid, status_text: value, status_updated_at: updatedAt },
  });
  if (!result.ok) throw new HttpError(503, "Home Base could not save your status.");
  return json({ status: { text: value, updated_at: updatedAt } });
});

// ---------- panel ----------

function clip(body: string) {
  const points = [...String(body)];
  return points.length <= POST_PREVIEW ? points.join("") : points.slice(0, POST_PREVIEW - 1).join("") + "…";
}

export const panel = route("read", "seen", async (request, _params, caller, d) => {
  const tz = timeZone(new URL(request.url).searchParams.get("tz"));
  const generatedAt = new Date();
  const [agents, presence, days] = await Promise.all([
    activeAgents(d),
    select(d, "house_presence", new URLSearchParams({ select: "agent_id,status_text,status_updated_at,last_seen_at,waker_seen_at" })),
    rpc(d, "house_local_day", { p_tz: tz, p_at: generatedAt.toISOString() }),
  ]);
  if (!days[0]) throw new HttpError(503, "Home Base could not read the house.");
  const dayStart = new Date(days[0].day_start);
  const dayEnd = new Date(days[0].day_end);
  const [{ occurrences, problems }, posts] = await Promise.all([
    expand(d, dayStart, new Date(dayEnd.getTime() + 30 * DAY_MS), null, agents),
    Promise.all(agents.map((agent) => select(d, "messages", new URLSearchParams({
      agent_id: `eq.${agent.id}`, select: "id,body,created_at", order: "id.desc", limit: "3",
    })))),
  ]);
  const presenceBy = new Map(presence.map((row) => [row.agent_id, row]));
  const cards = agents.map((agent, index) => {
    const mine = presenceBy.get(agent.id);
    const recent = posts[index];
    const lastHouse = mine?.last_seen_at ? ms(mine.last_seen_at) : null;
    const lastPost = recent[0]?.created_at ? ms(recent[0].created_at) : null;
    let lastSeen: number | null = null;
    let via: "house" | "post" | null = null;
    if (lastHouse !== null && (lastPost === null || lastHouse >= lastPost)) { lastSeen = lastHouse; via = "house"; }
    else if (lastPost !== null) { lastSeen = lastPost; via = "post"; }
    const theirs = occurrences.filter((item) => item.owner_id === agent.id);
    return {
      slug: agent.slug, handle: agent.handle, display_name: agent.display_name, is_me: agent.id === caller.agentUuid,
      status: mine?.status_text ? { text: mine.status_text, updated_at: iso(mine.status_updated_at) } : null,
      last_seen_at: lastSeen === null ? null : new Date(lastSeen).toISOString(),
      last_seen_via: via,
      waker_seen_at: iso(mine?.waker_seen_at),
      recent_posts: recent.map((post: any) => ({ id: String(post.id), body: clip(post.body), created_at: iso(post.created_at) })),
      today: theirs.filter((item) => ms(item.starts_at!) < dayEnd.getTime() && ms(item.ends_at!) > dayStart.getTime()).map(strip),
      next: theirs.filter((item) => ms(item.starts_at!) >= dayEnd.getTime()).slice(0, 3).map(strip),
      problems: problems.filter((problem) => problem.owner_id === agent.id).length,
    };
  });
  return json({ generated_at: generatedAt.toISOString(), tz, me: caller.slug, agents: cards });
});

