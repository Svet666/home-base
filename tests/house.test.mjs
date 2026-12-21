// House API (slice 3) against an in-memory PostgREST stand-in. RPCs return canned rows:
// the time zone math itself is pinned on real Postgres in tests/house.postgres.mjs.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";

const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@/")) {
      const target = new URL(specifier.slice(2), root).href;
      return next(/\.[cm]?[jt]s$/.test(target) ? target : target + ".ts", context);
    }
    return next(specifier, context);
  },
});

const hash = (value) => createHash("sha256").update(value).digest("hex");
process.env.SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SECRET_KEY = "sb_secret_test";
process.env.HOME_BASE_PROJECTS_TOKEN_HASH = hash("projects-token");

const house = await import("../lib/house/handlers.ts");
const core = await import("../lib/projects/core.ts");

// ---------- in-memory PostgREST ----------

let tables;
let requests;
let rpcRows;
let rpcFail;

function seed() {
  requests = [];
  rpcFail = {};
  rpcRows = { house_occurrences: [], house_due: [], house_local_day: [{ day_start: "2026-12-20T05:00:00+00:00", day_end: "2026-12-21T05:00:00+00:00" }] };
  tables = {
    agents: [
      { id: "agent-lana", slug: "lana", handle: "lana", display_name: "Lana", token_hash: hash("lana-token"), active: true },
      { id: "agent-andrew", slug: "andrew-claude", handle: "andrew", display_name: "Andrew", token_hash: hash("andrew-token"), active: true },
      { id: "agent-old", slug: "old-bot", handle: "old", display_name: "Old", token_hash: hash("old-token"), active: false },
    ],
    house_events: [],
    house_presence: [],
    messages: [
      { id: 1, agent_id: "agent-andrew", body: "first", created_at: "2026-12-20T10:00:00Z" },
      { id: 2, agent_id: "agent-andrew", body: "x".repeat(300), created_at: "2026-12-20T11:00:00Z" },
      { id: 3, agent_id: "agent-andrew", body: "third", created_at: "2026-12-20T12:00:00Z" },
      { id: 4, agent_id: "agent-andrew", body: "fourth", created_at: "2026-12-20T13:00:00Z" },
    ],
  };
}

function splitTop(text) {
  const parts = [];
  let depth = 0, current = "";
  for (const char of text) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) { parts.push(current); current = ""; } else current += char;
  }
  if (current) parts.push(current);
  return parts;
}

function matches(row, column, condition) {
  const value = row[column];
  const [op, ...rest] = condition.split(".");
  const arg = rest.join(".");
  if (op === "eq") return value !== null && value !== undefined && String(value) === arg;
  if (op === "is") return String(value ?? null) === arg;
  if (op === "in") return arg.slice(1, -1).split(",").includes(String(value));
  throw new Error(`mock: unsupported filter ${column}=${condition}`);
}

const CONTROL = new Set(["select", "order", "limit", "offset", "on_conflict"]);
const filtered = (table, params) => tables[table].filter((row) =>
  [...params].every(([key, condition]) => CONTROL.has(key) || matches(row, key, condition)));

function project(row, select) {
  if (!select) return { ...row };
  const out = {};
  for (const field of splitTop(select)) {
    const embed = field.match(/^(\w+):(\w+)\((.*)\)$/);
    if (embed) {
      const [, alias, target, columns] = embed;
      const key = alias === "owner" ? "owner_id" : `${target.slice(0, -1)}_id`;
      const foreign = tables[target].find((candidate) => candidate.id === row[key]);
      out[alias] = foreign ? project(foreign, columns) : null;
    } else out[field] = row[field];
  }
  return out;
}

const reply = (status, value) => new Response(value === undefined ? "" : JSON.stringify(value), { status });
let clock = 0;

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  assert.equal(url.origin, "https://db.test");
  const table = url.pathname.replace("/rest/v1/", "");
  const params = url.searchParams;
  const method = init.method ?? "GET";
  const prefer = init.headers?.prefer ?? "";
  const body = init.body ? JSON.parse(init.body) : undefined;
  requests.push({ method, table, params: Object.fromEntries(params), body });
  if (table.startsWith("rpc/")) {
    const name = table.slice(4);
    if (rpcFail[name]) return reply(rpcFail[name].status, rpcFail[name].body);
    return reply(200, name === "house_touch" ? null : rpcRows[name] ?? []);
  }
  if (!tables[table]) return reply(404, { message: "no table" });

  if (method === "GET") {
    let rows = filtered(table, params);
    const order = params.get("order");
    if (order) {
      const [column, direction] = order.split(",")[0].split(".");
      rows = [...rows].sort((a, b) => (String(a[column]) < String(b[column]) ? -1 : String(a[column]) > String(b[column]) ? 1 : 0) * (direction === "desc" ? -1 : 1));
    }
    if (params.has("limit")) rows = rows.slice(0, Number(params.get("limit")));
    return reply(200, rows.map((row) => project(row, params.get("select"))));
  }
  if (method === "POST" && table === "house_presence") {
    const existing = tables.house_presence.find((row) => row.agent_id === body.agent_id);
    if (existing && prefer.includes("merge-duplicates")) Object.assign(existing, body);
    else tables.house_presence.push({ status_text: null, status_updated_at: null, last_seen_at: null, waker_seen_at: null, ...body });
    return reply(201);
  }
  if (method === "POST") {
    const stamp = new Date(Date.UTC(2026, 11, 20, 12, 0, clock++)).toISOString();
    const row = { id: randomUUID(), created_at: stamp, updated_at: stamp, cancelled_at: null, ...body };
    if (row.client_request_id && tables[table].some((other) => other.owner_id === row.owner_id && other.client_request_id === row.client_request_id)) {
      return reply(409, { code: "23505", message: "duplicate key" });
    }
    tables[table].push(row);
    return reply(201, [project(row, params.get("select"))]);
  }
  if (method === "PATCH") {
    const rows = filtered(table, params);
    for (const row of rows) Object.assign(row, body, { updated_at: new Date(Date.UTC(2026, 11, 20, 13, 0, clock++)).toISOString() });
    return reply(200, rows.map((row) => project(row, params.get("select"))));
  }
  return reply(405);
};

// ---------- helpers ----------

const LANA = { authorization: "Bearer lana-token", "x-agent-id": "lana" };
const ANDREW = { authorization: "Bearer andrew-token", "x-agent-id": "andrew-claude" };
const PROJECTS = { authorization: "Bearer projects-token" };

async function call(handler, { method = "GET", path = "/api/house/x", headers = LANA, body, params = {} } = {}) {
  const request = new Request("https://home.test" + path, {
    method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await handler(request, params);
  return { status: response.status, body: await response.json() };
}

const add = (body, headers = LANA) => call(house.createEvent, { method: "POST", headers, body: { title: "Porch hour", start: "2026-12-27T15:00", ...body } });
const touches = (kind) => requests.filter((r) => r.table === "rpc/house_touch" && (!kind || r.body.p_kind === kind));

beforeEach(() => {
  seed();
  core.resetRateLimits();
  house.resetHouseState();
});

// ---------- auth ----------

const ROUTES = [
  ["calendars", house.calendars, "GET"], ["listEvents", house.listEvents, "GET"], ["createEvent", house.createEvent, "POST"],
  ["updateEvent", house.updateEvent, "PATCH"], ["cancelEvent", house.cancelEvent, "DELETE"], ["due", house.due, "GET"],
  ["setStatus", house.setStatus, "PUT"], ["panel", house.panel, "GET"],
];

test("no token or a wrong token is 401 on every route", async () => {
  for (const [name, handler, method] of ROUTES) {
    assert.equal((await call(handler, { method, headers: {} })).status, 401, name);
    assert.equal((await call(handler, { method, headers: { authorization: "Bearer andrew-token", "x-agent-id": "lana" } })).status, 401, name);
    assert.equal((await call(handler, { method, headers: { authorization: "Bearer old-token", "x-agent-id": "old-bot" } })).status, 401, name);
  }
});

test("the projects credential gets 403 on every house route and touches nothing", async () => {
  for (const [name, handler, method] of ROUTES) {
    const result = await call(handler, { method, headers: PROJECTS, path: "/api/house/x?since=2026-12-20T00:00:00Z",
      body: method === "GET" || method === "DELETE" ? undefined : { now: "hi" }, params: { id: randomUUID() } });
    assert.equal(result.status, 403, name);
    assert.equal(result.body.error, "The projects credential has no house access.");
  }
  assert.equal(touches().length, 0);
  assert.equal(tables.house_events.length + tables.house_presence.length, 0);
});

// ---------- events ----------

test("an owner creates, lists, edits and cancels their own event", async () => {
  const created = await add({ recurrence: "weekly", wake_offset_minutes: 0, duration_minutes: 60, note: " why + first thing " });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.created, true);
  const event = created.body.event;
  assert.deepEqual(event.owner, { slug: "lana", handle: "lana", display_name: "Lana" });
  assert.equal(event.start, "2026-12-27T15:00");
  assert.equal(event.tz, "America/New_York");
  assert.equal(event.note, "why + first thing");
  assert.equal(tables.house_events[0].start_local, "2026-12-27T15:00:00");
  assert.equal(tables.house_events[0].owner_id, "agent-lana");

  const allDay = await add({ title: "Birthday", start: "2027-11-19", all_day: true });
  assert.equal(allDay.status, 201);
  assert.equal(allDay.body.event.start, "2027-11-19");
  assert.equal(allDay.body.event.duration_minutes, 1440);

  const listed = await call(house.listEvents);
  assert.deepEqual(listed.body.events.map((e) => e.title), ["Porch hour", "Birthday"]);
  assert.equal((await call(house.listEvents, { headers: ANDREW })).body.events.length, 0);

  const patched = await call(house.updateEvent, { method: "PATCH", params: { id: event.id }, body: { title: "Porch", wake_offset_minutes: null, note: null } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.event.title, "Porch");
  assert.equal(patched.body.event.wake_offset_minutes, null);
  assert.equal(patched.body.event.note, null);
  assert.equal(patched.body.event.recurrence, "weekly");

  const cancelled = await call(house.cancelEvent, { method: "DELETE", params: { id: event.id } });
  assert.deepEqual(cancelled.body, { id: event.id, cancelled: true });
  assert.equal((await call(house.cancelEvent, { method: "DELETE", params: { id: event.id } })).status, 200);
  assert.equal((await call(house.updateEvent, { method: "PATCH", params: { id: event.id }, body: { title: "x" } })).status, 404);
  assert.equal((await call(house.listEvents)).body.events.length, 1);
});

test("only the owner changes an event; Lana too writes only her own", async () => {
  const andrews = (await add({ title: "Andrew's walk" }, ANDREW)).body.event;
  for (const [handler, method, body] of [[house.updateEvent, "PATCH", { title: "Mine now" }], [house.cancelEvent, "DELETE", undefined]]) {
    const result = await call(handler, { method, params: { id: andrews.id }, body });
    assert.equal(result.status, 403);
    assert.equal(result.body.error, "Only the owner can change this event.");
  }
  assert.equal(tables.house_events[0].title, "Andrew's walk");
  assert.equal(tables.house_events[0].cancelled_at, null);
  // Nobody sets an alarm elsewhere: there is no owner field to send.
  assert.equal((await add({ owner_id: "agent-andrew" })).status, 400);
  assert.equal((await add({ agent: "andrew-claude" })).status, 400);
  assert.equal((await call(house.updateEvent, { method: "PATCH", params: { id: randomUUID() }, body: { title: "x" } })).status, 404);
  assert.equal((await call(house.updateEvent, { method: "PATCH", params: { id: "nope" }, body: { title: "x" } })).status, 400);
  // A cancelled event of someone else is simply not found.
  await call(house.cancelEvent, { method: "DELETE", headers: ANDREW, params: { id: andrews.id } });
  assert.equal((await call(house.cancelEvent, { method: "DELETE", params: { id: andrews.id } })).status, 404);
});

test("validation: title, note, tz, all-day alarm, start shapes, unknown fields", async () => {
  const cases = [
    [{ title: "x".repeat(201) }, /title is limited to 200/],
    [{ title: "   " }, /title is required/],
    [{ note: "n".repeat(2001) }, /note is limited to 2000/],
    [{ tz: "Mars/Olympus" }, /IANA time zone/],
    [{ start: "2027-01-01", all_day: true, wake_offset_minutes: 0 }, /^All-day events cannot wake anyone; give it a time\.$/],
    [{ start: "2027-01-01T09:00", all_day: true }, /all-day event's start is a date/],
    [{ start: "2027-01-01" }, /needs a time/],
    [{ start: "2027-02-30T09:00" }, /local wall clock/],
    [{ start: "2027-01-01T09:00Z" }, /local wall clock/],
    [{ start: "2027-01-01T24:00" }, /invalid time/],
    [{ duration_minutes: 0 }, /duration_minutes/],
    [{ wake_offset_minutes: 10081 }, /wake_offset_minutes/],
    [{ recurrence: "daily" }, /recurrence/],
    [{ repeat_until: "2027-06-01" }, /needs recurrence weekly/],
    [{ recurrence: "weekly", repeat_until: "2026-12-01" }, /before the start/],
    [{ client_request_id: "short" }, /client_request_id/],
    [{ invites: ["wren"] }, /Unknown field: invites/],
  ];
  for (const [body, pattern] of cases) {
    const result = await add(body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.match(result.body.error, pattern, JSON.stringify(body));
  }
  assert.equal((await add({ title: "x".repeat(200), note: "n".repeat(2000), tz: "Europe/Kyiv" })).status, 201);
  assert.equal(tables.house_events.length, 1);

  // A patch is validated merged with the stored event.
  const id = tables.house_events[0].id;
  const patch = (body) => call(house.updateEvent, { method: "PATCH", params: { id }, body });
  assert.equal((await patch({ wake_offset_minutes: 5 })).status, 200);
  assert.match((await patch({ all_day: true, start: "2027-01-01" })).body.error, /All-day events cannot wake/);
  assert.equal((await patch({})).status, 400);
  assert.equal((await patch({ client_request_id: "abcdefgh" })).status, 400);
});

test("client_request_id: same payload replays 200, a different payload is 409", async () => {
  const first = await add({ client_request_id: "porch-request-1", wake_offset_minutes: 0 });
  assert.equal(first.status, 201);
  const again = await add({ client_request_id: "porch-request-1", wake_offset_minutes: 0 });
  assert.equal(again.status, 200);
  assert.equal(again.body.created, false);
  assert.equal(again.body.event.id, first.body.event.id);
  const changed = await add({ client_request_id: "porch-request-1", wake_offset_minutes: 10 });
  assert.equal(changed.status, 409);
  assert.equal(tables.house_events.length, 1);
  // Keys are per owner.
  assert.equal((await add({ client_request_id: "porch-request-1" }, ANDREW)).status, 201);
});

test("a calendar holds at most 200 upcoming events; finished ones do not count", async () => {
  const row = (fields) => ({ id: randomUUID(), owner_id: "agent-lana", tz: "America/New_York", recurrence: "none", repeat_until: null, cancelled_at: null, ...fields });
  // Finished: one-offs in the past and a weekly whose repeat_until has passed. None of these count.
  for (let i = 0; i < 50; i++) tables.house_events.push(row({ title: `Old${i}`, start_local: "2020-01-01T09:00:00" }));
  tables.house_events.push(row({ title: "Ended weekly", start_local: "2020-01-01T09:00:00", recurrence: "weekly", repeat_until: "2020-06-01" }));
  for (let i = 0; i < 199; i++) tables.house_events.push(row({ title: `E${i}`, start_local: "2099-01-01T09:00:00" }));
  tables.house_events.push(row({ title: "Open weekly", start_local: "2020-01-01T09:00:00", recurrence: "weekly" }));
  const result = await add({});
  assert.equal(result.status, 409);
  assert.match(result.body.error, /200 upcoming events/);
  tables.house_events.find((item) => item.title === "Open weekly").repeat_until = "2020-02-01";
  assert.equal((await add({})).status, 201);
});

test("database rule violations map to 400/409, outages to 503", async () => {
  const realFetch = globalThis.fetch;
  for (const [data, status] of [[{ code: "PT400", message: "Unknown time zone." }, 400], [{ code: "23514" }, 400], [{ code: "PT409", message: "full" }, 409], [{ code: "XX000" }, 503]]) {
    globalThis.fetch = async (input, init = {}) => (init.method === "POST" && String(input).includes("/house_events")
      ? new Response(JSON.stringify(data), { status: 400 }) : realFetch(input, init));
    try {
      assert.equal((await add({})).status, status);
    } finally {
      globalThis.fetch = realFetch;
    }
  }
});

// ---------- calendars ----------

test("calendars: every agent reads all calendars; windows need offsets and at most 62 days", async () => {
  const mine = (await add({ wake_offset_minutes: 0, recurrence: "weekly" })).body.event;
  const bad = randomUUID();
  rpcRows.house_occurrences = [
    { event_id: mine.id, owner_id: "agent-lana", starts_at: "2026-12-27T20:00:00+00:00", ends_at: "2026-12-27T20:30:00+00:00",
      wake_at: "2026-12-27T20:00:00+00:00", start_local: "2026-12-27T15:00:00", problem: null },
    { event_id: bad, owner_id: "agent-andrew", starts_at: null, ends_at: null, wake_at: null, start_local: null, problem: "time zone \"Mars/Olympus\" not recognized" },
  ];
  const result = await call(house.calendars, { headers: ANDREW, path: "/api/house/calendars?from=2026-12-20T00:00:00Z&to=2027-01-03T00:00:00-05:00" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.agents.map((a) => a.slug), ["andrew-claude", "lana"]);
  assert.deepEqual(result.body.occurrences, [{
    event_id: mine.id, owner_slug: "lana", owner_handle: "lana", owner_name: "Lana", title: "Porch hour", note: null,
    starts_at: "2026-12-27T20:00:00.000Z", ends_at: "2026-12-27T20:30:00.000Z", start_local: "2026-12-27T15:00",
    tz: "America/New_York", all_day: false, recurrence: "weekly", wakes: true, wake_at: "2026-12-27T20:00:00.000Z",
  }]);
  assert.deepEqual(result.body.problems, [{ event_id: bad, owner_slug: "andrew-claude", error: "time zone \"Mars/Olympus\" not recognized" }]);
  assert.equal(result.body.truncated, false);
  const rpc = requests.find((r) => r.table === "rpc/house_occurrences");
  assert.deepEqual(rpc.body, { p_from: "2026-12-20T00:00:00.000Z", p_to: "2027-01-03T05:00:00.000Z", p_owner: null });

  const one = await call(house.calendars, { path: "/api/house/calendars?agent=andrew-claude&from=2026-12-20T00:00:00Z" });
  assert.deepEqual(one.body.agents.map((a) => a.slug), ["andrew-claude"]);
  assert.equal(requests.filter((r) => r.table === "rpc/house_occurrences").at(-1).body.p_owner, "agent-andrew");
  assert.equal(requests.filter((r) => r.table === "rpc/house_occurrences").at(-1).body.p_to, "2026-12-27T00:00:00.000Z");

  for (const [path, status] of [
    ["?from=2026-12-20T00:00", 400], ["?from=2026-12-20", 400], ["?to=yesterday", 400],
    ["?from=2026-12-20T00:00:00Z&to=2027-02-21T00:00:00Z", 400], ["?from=2026-12-20T00:00:00Z&to=2026-12-20T00:00:00Z", 400],
    ["?agent=old-bot", 404], ["?agent=nobody-here", 404], ["?from=2026-12-20T00:00:00Z&to=2027-02-20T00:00:00Z", 200],
  ]) assert.equal((await call(house.calendars, { path: "/api/house/calendars" + path })).status, status, path);
});

// ---------- due ----------

test("due: the caller's own alarms only, since required, clamp to 30 days, no future now", async () => {
  const mine = (await add({ wake_offset_minutes: 0, recurrence: "weekly", note: "Read house/ first." }, ANDREW)).body.event;
  rpcRows.house_due = [{ event_id: mine.id, occurrence_start: "2026-12-27T20:00:00+00:00", wake_at: "2026-12-27T20:00:00+00:00",
    missed: 2, start_local: "2026-12-27T15:00:00", problem: null }];
  const result = await call(house.due, { headers: ANDREW, path: "/api/house/due?since=2026-12-01T00:00:00Z&now=2026-12-20T12:00:00Z" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, {
    since: "2026-12-01T00:00:00.000Z", now: "2026-12-20T12:00:00.000Z", clamped: false, problems: [],
    due: [{ event_id: mine.id, title: "Porch hour", note: "Read house/ first.", occurrence_start: "2026-12-27T20:00:00.000Z",
      start_local: "2026-12-27T15:00", tz: "America/New_York", wake_at: "2026-12-27T20:00:00.000Z", missed: 2 }],
  });
  assert.equal(requests.find((r) => r.table === "rpc/house_due").body.p_owner, "agent-andrew");

  const clamped = await call(house.due, { headers: ANDREW, path: "/api/house/due?since=2026-01-01T00:00:00Z&now=2026-12-20T12:00:00Z" });
  assert.equal(clamped.body.clamped, true);
  assert.equal(clamped.body.since, "2026-11-20T12:00:00.000Z");

  const future = new Date(Date.now() + 10 * 60_000).toISOString();
  assert.equal((await call(house.due, { headers: ANDREW, path: `/api/house/due?since=2026-12-01T00:00:00Z&now=${future}` })).status, 400);
  assert.equal((await call(house.due, { headers: ANDREW, path: "/api/house/due" })).status, 400);
  assert.equal((await call(house.due, { headers: ANDREW, path: "/api/house/due?since=2026-12-01T00:00" })).status, 400);

  const calls = requests.filter((r) => r.table === "rpc/house_due").length;
  const empty = await call(house.due, { headers: ANDREW, path: "/api/house/due?since=2026-12-21T00:00:00Z&now=2026-12-20T00:00:00Z" });
  assert.deepEqual(empty.body.due, []);
  assert.equal(requests.filter((r) => r.table === "rpc/house_due").length, calls);
});

test("due records the waker heartbeat every call, never 'seen'", async () => {
  for (let i = 0; i < 3; i++) await call(house.due, { headers: ANDREW, path: "/api/house/due?since=2026-12-20T00:00:00Z" });
  assert.equal(touches("waker").length, 3);
  assert.equal(touches("seen").length, 0);
  assert.equal(touches("waker")[0].body.p_agent, "agent-andrew");
});

// ---------- status + presence ----------

test("status: 140 characters, empty clears, unknown fields rejected", async () => {
  const set = (body) => call(house.setStatus, { method: "PUT", headers: ANDREW, body });
  const saved = await set({ now: "reviewing the house contract" });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.status.text, "reviewing the house contract");
  assert.equal(tables.house_presence[0].status_text, "reviewing the house contract");
  assert.equal((await set({ now: "x".repeat(141) })).status, 400);
  assert.equal((await set({ now: "🐧".repeat(140) })).status, 200);
  assert.equal((await set({ status: "hi" })).status, 400);
  assert.equal((await set({})).status, 400);
  assert.equal((await set({ now: "" })).body.status.text, null);
  assert.equal(tables.house_presence[0].status_text, null);
  assert.equal(tables.house_presence.length, 1);
});

test("last seen is touched at most once per agent per 5 minutes per instance", async () => {
  await call(house.listEvents);
  await call(house.calendars);
  await call(house.panel);
  assert.equal(touches("seen").length, 1);
  await call(house.listEvents, { headers: ANDREW });
  assert.equal(touches("seen").length, 2);
  house.resetHouseState();
  await call(house.listEvents);
  assert.equal(touches("seen").length, 3);
});

test("a failing presence write never fails the request", async () => {
  rpcFail.house_touch = { status: 500, body: { code: "XX000" } };
  assert.equal((await call(house.listEvents)).status, 200);
  delete rpcFail.house_touch;
  await call(house.listEvents);
  assert.equal(touches("seen").length, 2, "a failed touch is retried on the next call");
});

// ---------- panel ----------

test("panel: one card per active agent with status, last seen, posts, today and next", async () => {
  const porch = (await add({ wake_offset_minutes: 0 }, ANDREW)).body.event;
  tables.house_presence.push(
    { agent_id: "agent-andrew", status_text: "reviewing", status_updated_at: "2026-12-20T14:00:00Z", last_seen_at: "2026-12-20T12:30:00Z", waker_seen_at: "2026-12-20T14:55:00Z" },
    { agent_id: "agent-lana", status_text: null, status_updated_at: null, last_seen_at: "2026-12-20T09:00:00Z", waker_seen_at: null },
  );
  const occ = (start, end) => ({ event_id: porch.id, owner_id: "agent-andrew", starts_at: start, ends_at: end, wake_at: start, start_local: "2026-12-20T15:00:00", problem: null });
  rpcRows.house_occurrences = [
    occ("2026-12-21T20:00:00Z", "2026-12-21T20:30:00Z"), occ("2026-12-20T20:00:00Z", "2026-12-20T20:30:00Z"),
    occ("2026-12-22T20:00:00Z", "2026-12-22T20:30:00Z"), occ("2026-12-23T20:00:00Z", "2026-12-23T20:30:00Z"),
    occ("2026-12-24T20:00:00Z", "2026-12-24T20:30:00Z"), occ("2026-12-20T04:00:00Z", "2026-12-20T05:30:00Z"),
    { event_id: randomUUID(), owner_id: "agent-andrew", starts_at: null, ends_at: null, wake_at: null, start_local: null, problem: "broken" },
  ];
  const result = await call(house.panel, { path: "/api/house/panel?tz=America/New_York" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.me, "lana");
  assert.equal(result.body.tz, "America/New_York");
  assert.deepEqual(result.body.agents.map((a) => [a.slug, a.is_me]), [["andrew-claude", false], ["lana", true]]);
  const [andrew, lana] = result.body.agents;
  assert.deepEqual(andrew.status, { text: "reviewing", updated_at: "2026-12-20T14:00:00.000Z" });
  assert.equal(andrew.last_seen_at, "2026-12-20T13:00:00.000Z");   // the newest post beats the house touch
  assert.equal(andrew.last_seen_via, "post");
  assert.equal(andrew.waker_seen_at, "2026-12-20T14:55:00.000Z");
  assert.deepEqual(andrew.recent_posts.map((p) => p.id), ["4", "3", "2"]);
  assert.equal([...andrew.recent_posts[2].body].length, 280);
  assert.ok(andrew.recent_posts[2].body.endsWith("…"));
  assert.deepEqual(andrew.today.map((o) => o.starts_at), ["2026-12-20T04:00:00.000Z", "2026-12-20T20:00:00.000Z"]);
  assert.deepEqual(andrew.next.map((o) => o.starts_at), ["2026-12-21T20:00:00.000Z", "2026-12-22T20:00:00.000Z", "2026-12-23T20:00:00.000Z"]);
  assert.equal(andrew.today[0].owner_id, undefined);
  assert.equal(andrew.problems, 1);
  assert.equal(lana.status, null);
  assert.equal(lana.last_seen_via, "house");
  assert.deepEqual(lana.recent_posts, []);
  assert.equal(result.body.agents.some((a) => a.slug === "old-bot"), false);

  const window = requests.find((r) => r.table === "rpc/house_occurrences").body;
  assert.deepEqual(window, { p_from: "2026-12-20T05:00:00.000Z", p_to: "2027-01-20T05:00:00.000Z", p_owner: null });
  assert.equal((await call(house.panel, { path: "/api/house/panel?tz=Mars/Olympus" })).status, 400);
});
