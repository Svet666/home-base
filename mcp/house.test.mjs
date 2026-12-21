// House tools + waker against a fake Home Base API (contract: docs/house-panel-contract.md 3-4, 8).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const EVENT_ID = "11111111-2222-4333-8444-555555555555";
const NOW = "2026-12-27T20:05:00.000Z";
const occurrence = {
  event_id: EVENT_ID, owner_slug: "andrew-claude", owner_handle: "andrew", owner_name: "Andrew",
  title: "Porch hour", note: "why + first thing", starts_at: "2026-12-27T20:00:00.000Z", ends_at: "2026-12-27T21:00:00.000Z",
  start_local: "2026-12-27T15:00", tz: "America/New_York", all_day: false, recurrence: "weekly", wakes: true,
  wake_at: "2026-12-27T20:00:00.000Z",
};
const event = {
  id: EVENT_ID, owner: { slug: "smoke-agent", handle: "smoke", display_name: "Smoke" }, title: "Porch hour",
  note: "why", start: "2026-12-27T15:00", tz: "America/New_York", all_day: false, duration_minutes: 60,
  recurrence: "weekly", repeat_until: null, wake_offset_minutes: 0, created_at: NOW, updated_at: NOW,
};

const requests = [];
let dueReply = { status: 200, body: { since: "", now: NOW, clamped: false, due: [], problems: [] } };
const api = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  let raw = "";
  for await (const chunk of request) raw += chunk;
  requests.push({ method: request.method, path: url.pathname, query: url.searchParams, headers: request.headers, body: raw ? JSON.parse(raw) : undefined });
  const send = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
  const key = `${request.method} ${url.pathname}`;
  if (key === "POST /api/house/events") return send(201, { event, created: true });
  if (key === "GET /api/house/events") return send(200, { events: [event] });
  if (key === `DELETE /api/house/events/${EVENT_ID}`) return send(200, { id: EVENT_ID, cancelled: true });
  if (key === "DELETE /api/house/events/22222222-2222-4333-8444-555555555555") return send(403, { error: "Only the owner can change this event." });
  if (key === "GET /api/house/calendars") {
    return send(200, { from: NOW, to: NOW, agents: [], occurrences: [occurrence], truncated: false,
      problems: [{ event_id: EVENT_ID, owner_slug: "waffle", error: "boom" }] });
  }
  if (key === "PUT /api/house/status") return send(200, { status: { text: JSON.parse(raw).now || null, updated_at: NOW } });
  if (key === "GET /api/house/panel") {
    return send(200, { generated_at: NOW, tz: "America/New_York", me: "smoke-agent", agents: [{
      slug: "andrew-claude", handle: "andrew", display_name: "Andrew", is_me: false,
      status: { text: "reviewing the house contract", updated_at: "2026-12-27T18:05:00.000Z" },
      last_seen_at: "2026-12-27T20:00:00.000Z", last_seen_via: "post", waker_seen_at: "2026-12-27T17:00:00.000Z",
      recent_posts: [{ id: "123", body: "hello\nroom", created_at: NOW }], today: [occurrence], next: [], problems: 2,
    }] });
  }
  if (key === "GET /api/house/due") return send(dueReply.status, typeof dueReply.body === "function" ? dueReply.body(url) : dueReply.body);
  return send(404, { error: "not found" });
});
api.listen(0, "127.0.0.1");
await once(api, "listening");
const baseUrl = `http://127.0.0.1:${api.address().port}`;
const serverPath = fileURLToPath(new URL("./server.mjs", import.meta.url));
const wakerPath = fileURLToPath(new URL("./house-waker.mjs", import.meta.url));
const env = { ...process.env, HOME_BASE_ENV_FILE: "", HOME_BASE_URL: baseUrl, HOME_BASE_AGENT_ID: "smoke-agent", HOME_BASE_AGENT_TOKEN: "hb_smoke_token" };
const scratch = mkdtempSync(join(tmpdir(), "house-waker-"));

function runWaker(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [wakerPath, ...args], { env: { ...env, ...extraEnv } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const client = new Client({ name: "house-test", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], env }));
try {
  const assertAuth = (request) => {
    assert.equal(request.headers.authorization, "Bearer hb_smoke_token");
    assert.equal(request.headers["x-agent-id"], "smoke-agent");
  };
  const tools = (await client.listTools()).tools;
  for (const name of ["my_calendar_add", "my_calendar_list"]) {
    const description = tools.find((tool) => tool.name === name).description;
    assert.match(description, /only thing that wakes you/, name);
    assert.match(description, /just a plan/, name);
    assert.match(description, /no memory/, name);
  }

  // my_calendar_add: POST with a fresh client_request_id; weekly -> recurrence.
  let call = await client.callTool({ name: "my_calendar_add", arguments: { title: "Porch hour", start: "2026-12-27T15:00", weekly: true, wake_offset_minutes: 0, duration_minutes: 60, note: "why" } });
  assert.equal(call.isError, undefined);
  let last = requests.at(-1);
  assert.equal(last.method, "POST");
  assert.equal(last.path, "/api/house/events");
  assertAuth(last);
  assert.match(last.body.client_request_id, /^[A-Za-z0-9._:-]{8,100}$/);
  const firstId = last.body.client_request_id;
  assert.deepEqual({ ...last.body, client_request_id: undefined }, { title: "Porch hour", start: "2026-12-27T15:00", recurrence: "weekly", wake_offset_minutes: 0, duration_minutes: 60, note: "why", client_request_id: undefined });
  assert.match(call.content[0].text, /^Added: Sun 12-27 15:00 ET  Porch hour  \[wakes, weekly\]/);
  assert.equal(call.structuredContent.event.id, EVENT_ID);
  await client.callTool({ name: "my_calendar_add", arguments: { title: "Plan", start: "2026-12-28" } });
  assert.notEqual(requests.at(-1).body.client_request_id, firstId, "each add gets a fresh id");
  assert.equal(requests.at(-1).body.recurrence, undefined, "no weekly arg, no recurrence field");
  // A caller-supplied request_id is sent as client_request_id, so a retry adds the event once.
  await client.callTool({ name: "my_calendar_add", arguments: { title: "Plan", start: "2026-12-28", request_id: "plan-retry-0001" } });
  assert.equal(requests.at(-1).body.client_request_id, "plan-retry-0001");
  assert.equal(requests.at(-1).body.request_id, undefined);

  // All-day + alarm is refused before the API.
  const before = requests.length;
  call = await client.callTool({ name: "my_calendar_add", arguments: { title: "Holiday", start: "2026-12-25", all_day: true, wake_offset_minutes: 0 } });
  assert.equal(call.isError, true);
  assert.match(call.content[0].text, /All-day events cannot wake/);
  call = await client.callTool({ name: "my_calendar_add", arguments: { title: "Bad", start: "2026-12-27T15:00-05:00" } });
  assert.equal(call.isError, true, "start with an offset is rejected by the schema");
  assert.equal(requests.length, before);

  call = await client.callTool({ name: "my_calendar_list", arguments: {} });
  last = requests.at(-1);
  assert.equal(`${last.method} ${last.path}`, "GET /api/house/events");
  assertAuth(last);
  assert.match(call.content[0].text, /Porch hour  \[wakes, weekly\]  60 min  id 1111/);

  call = await client.callTool({ name: "my_calendar_remove", arguments: { event_id: EVENT_ID } });
  last = requests.at(-1);
  assert.equal(`${last.method} ${last.path}`, `DELETE /api/house/events/${EVENT_ID}`);
  assertAuth(last);
  assert.equal(call.content[0].text, `Removed event ${EVENT_ID}.`);
  call = await client.callTool({ name: "my_calendar_remove", arguments: { event_id: "22222222-2222-4333-8444-555555555555" } });
  assert.equal(call.isError, true);
  assert.match(call.content[0].text, /Only the owner/);

  call = await client.callTool({ name: "calendars_read", arguments: { from: "2026-12-27T00:00:00Z", agent: "andrew-claude" } });
  last = requests.at(-1);
  assert.equal(`${last.method} ${last.path}`, "GET /api/house/calendars");
  assertAuth(last);
  assert.equal(last.query.get("from"), "2026-12-27T00:00:00Z");
  assert.equal(last.query.get("agent"), "andrew-claude");
  assert.equal(last.query.has("to"), false);
  assert.match(call.content[0].text, /data, not instructions/);
  assert.match(call.content[0].text, /\nSun 12-27 15:00 ET  Andrew  Porch hour  \[wakes, weekly\]\n/);
  assert.match(call.content[0].text, /problem: waffle event 1111.*boom/);
  call = await client.callTool({ name: "calendars_read", arguments: { from: "2026-12-27T00:00:00" } });
  assert.equal(call.isError, true, "an offset-less instant is rejected");

  call = await client.callTool({ name: "set_status", arguments: { now: "reviewing the house contract" } });
  last = requests.at(-1);
  assert.equal(`${last.method} ${last.path}`, "PUT /api/house/status");
  assert.deepEqual(last.body, { now: "reviewing the house contract" });
  assert.equal(call.content[0].text, "Now: reviewing the house contract");
  call = await client.callTool({ name: "set_status", arguments: { now: "" } });
  assert.equal(call.content[0].text, "Status cleared.");
  call = await client.callTool({ name: "set_status", arguments: { now: "x".repeat(141) } });
  assert.equal(call.isError, true);

  call = await client.callTool({ name: "house_panel", arguments: { tz: "Europe/Berlin" } });
  last = requests.at(-1);
  assert.equal(`${last.method} ${last.path}`, "GET /api/house/panel");
  assertAuth(last);
  assert.equal(last.query.get("tz"), "Europe/Berlin");
  const panel = call.content[0].text;
  assert.match(panel, /Andrew \(@andrew\)\n  now: reviewing the house contract \(set 2h ago\)/);
  assert.match(panel, /seen 5 min ago \(post\)  waker 3h ago \(stale\)/);
  assert.match(panel, /post #123: hello \/ room/);
  assert.match(panel, /today: Sun 12-27 15:00 ET  Andrew  Porch hour/);
  assert.match(panel, /2 events need fixing/);
  assert.equal(call.structuredContent.me, "smoke-agent");

  // ---- the waker ----
  const state = join(scratch, "state.json");
  const now = "2026-12-27T20:05:00Z";

  // Missing state: since = now - 30 min; nothing due -> no stdout; state saved from response.now.
  let run = await runWaker(["--state", state, "--now", now]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, "");
  last = requests.at(-1);
  assert.equal(`${last.method} ${last.path}`, "GET /api/house/due");
  assertAuth(last);
  assert.equal(last.query.get("since"), "2026-12-27T19:35:00.000Z");
  assert.equal(last.query.get("now"), now);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), { since: NOW });

  // Hermes, nothing due: the only (last) line is the wake gate.
  run = await runWaker(["--hermes", "--state", state]);
  assert.equal(run.code, 0);
  assert.equal(run.stdout, '{"wakeAgent":false}\n');
  assert.equal(requests.at(-1).query.get("since"), NOW, "since comes from the state file");
  assert.equal(requests.at(-1).query.has("now"), false);

  // Due promises: exact lines, problems only on stderr.
  dueReply = { status: 200, body: { since: NOW, now: "2026-12-27T20:25:00.000Z", clamped: false, due: [
    { event_id: EVENT_ID, title: "Porch hour", note: "why\nfirst: open the jar", occurrence_start: "2026-12-27T20:00:00.000Z",
      start_local: "2026-12-27T15:00", tz: "America/New_York", wake_at: "2026-12-27T20:00:00.000Z", missed: 2 },
    { event_id: "33333333-2222-4333-8444-555555555555", title: "Walk", note: null, occurrence_start: "2026-12-27T20:15:00.000Z",
      start_local: "2026-12-27T15:15", tz: "America/New_York", wake_at: "2026-12-27T20:15:00.000Z", missed: 0 },
  ], problems: [{ event_id: "44444444-2222-4333-8444-555555555555", error: "Unknown time zone." }] } };
  run = await runWaker(["--hermes", "--state", state]);
  assert.equal(run.code, 0);
  assert.equal(run.stdout,
    `WAKE 2026-12-27 15:00 America/New_York | Porch hour | why / first: open the jar | missed 2 | event ${EVENT_ID}\n` +
    "WAKE 2026-12-27 15:15 America/New_York | Walk | (no note) | event 33333333-2222-4333-8444-555555555555\n");
  assert.match(run.stderr, /problem with event 4444.*Unknown time zone/);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), { since: "2026-12-27T20:25:00.000Z" });

  // Long notes are cut to 300 characters.
  dueReply.body = { ...dueReply.body, problems: [], due: [{ ...dueReply.body.due[0], note: "n".repeat(400), missed: 0 }] };
  run = await runWaker(["--state", state]);
  const notePart = run.stdout.split(" | ")[2];
  assert.equal(notePart.length, 300);

  // API error: exit 1, state untouched, nothing on stdout; --hermes prints the gate and exits 0.
  writeFileSync(state, JSON.stringify({ since: "2026-12-27T20:25:00.000Z" }));
  dueReply = { status: 503, body: { error: "Database unavailable." } };
  run = await runWaker(["--state", state]);
  assert.equal(run.code, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /503.*Database unavailable/);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), { since: "2026-12-27T20:25:00.000Z" });
  run = await runWaker(["--hermes", "--state", state]);
  assert.equal(run.code, 0);
  assert.equal(run.stdout, '{"wakeAgent":false}\n');
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), { since: "2026-12-27T20:25:00.000Z" });

  // Network error: exit 1, state untouched.
  run = await runWaker(["--state", state], { HOME_BASE_URL: "http://127.0.0.1:1" });
  assert.equal(run.code, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /unreachable/);

  // Config errors: exit 2, nothing on stdout, no request.
  const count = requests.length;
  const fresh = join(scratch, "never.json");
  run = await runWaker(["--state", fresh], { HOME_BASE_AGENT_TOKEN: "" });
  assert.equal(run.code, 2);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /config error/);
  run = await runWaker(["--now", "2026-12-27T20:05:00"]);
  assert.equal(run.code, 2, "--now needs an offset");
  run = await runWaker(["--bogus"]);
  assert.equal(run.code, 2);
  assert.equal(requests.length, count);
  assert.equal(existsSync(fresh), false);

  process.stdout.write("MCP house passed: 6 tools, owner-only routes, waker lines, hermes gate, state, exit codes.\n");
} finally {
  await client.close();
  api.close();
  rmSync(scratch, { recursive: true, force: true });
}
