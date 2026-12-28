// Today board API (slice 4) against a small in-memory PostgREST stand-in.
// The table's own checks and the one-open-title index are pinned on real Postgres in tests/today.postgres.mjs.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";

const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith("@/")) return next(specifier, context);
    const target = new URL(specifier.slice(2), root).href;
    return next(/\.[cm]?[jt]s$/.test(target) ? target : target + ".ts", context);
  },
});
const hash = (value) => createHash("sha256").update(value).digest("hex");
process.env.SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SECRET_KEY = "sb_secret_test";
process.env.HOME_BASE_PROJECTS_TOKEN_HASH = hash("projects-token");
const today = await import("../lib/today/handlers.ts");
const house = await import("../lib/house/handlers.ts");
const core = await import("../lib/projects/core.ts");

const agent = (name, slug = name, active = true) => ({
  id: `agent-${name}`, slug, handle: name, display_name: name[0].toUpperCase() + name.slice(1), token_hash: hash(`${name}-token`), active,
});
const DAY_START = "2026-12-28T05:00:00.000Z";
let tables;
let beforePatch;

beforeEach(() => {
  beforePatch = null;
  tables = {
    agents: [agent("lana"), agent("andrew", "andrew-claude"), agent("wren", "wren-actex"), agent("old", "old-bot", false)],
    projects: [
      { id: "p-actex", slug: "actex", title: "ACTEX", status: "active" },
      { id: "p-poetry", slug: "poetry-club", title: "Poetry club", status: "active" },
      { id: "p-gone", slug: "gone", title: "Gone", status: "archived" },
    ],
    today_items: [],
  };
  core.resetRateLimits();
  house.resetHouseState();
});

const answer = (status, value) => new Response(JSON.stringify(value), { status });
const norm = (value) => value.trim().toLowerCase();
const clash = (row) => row.status === "open" && tables.today_items.some((other) => other.id !== row.id && other.status === "open" &&
  other.owner_id === row.owner_id && other.project_id === row.project_id && norm(other.title) === norm(row.title));
const TITLE_CLASH = { code: "23505", message: 'duplicate key value violates unique constraint "today_items_one_open_title"' };

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const table = url.pathname.replace("/rest/v1/", "");
  if (table === "rpc/house_touch") return answer(200, null);
  if (table === "rpc/house_local_day") return answer(200, [{ day_start: DAY_START, day_end: "2026-12-29T05:00:00.000Z" }]);
  const pass = (row) => [...url.searchParams].every(([key, condition]) => {
    if (["select", "order", "limit"].includes(key)) return true;
    const at = condition.indexOf(".");
    const [op, arg] = [condition.slice(0, at), condition.slice(at + 1)];
    if (op === "eq" || op === "is") return String(row[key]) === arg;
    if (op === "in") return arg.slice(1, -1).split(",").includes(String(row[key]));
    if (op === "gte") return Date.parse(row[key]) >= Date.parse(arg);
    throw new Error(`mock: ${key}=${condition}`);
  });
  const body = init.body ? JSON.parse(init.body) : undefined;
  if ((init.method ?? "GET") === "GET") return answer(200, tables[table].filter(pass));
  if (init.method === "POST") {
    const stamp = new Date().toISOString();
    const row = { id: randomUUID(), status: "open", evidence: null, closed_by_id: null, closed_at: null, created_at: stamp, updated_at: stamp, ...body };
    if (clash(row)) return answer(409, TITLE_CLASH);
    tables[table].push(row);
    return answer(201, [row]);
  }
  beforePatch?.();
  const rows = tables[table].filter(pass);
  if (rows.some((row) => clash({ ...row, ...body }))) return answer(409, TITLE_CLASH);
  rows.forEach((row) => Object.assign(row, body));
  return answer(200, rows);
};

const as = (name, slug = name) => ({ authorization: `Bearer ${name}-token`, "x-agent-id": slug });
const LANA = as("lana"), ANDREW = as("andrew", "andrew-claude"), WREN = as("wren", "wren-actex");
async function call(handler, headers, body, { id, query = "" } = {}) {
  const response = await handler(new Request(`https://home.test/api/today${query}`, {
    method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), { id });
  return { status: response.status, ...(await response.json()) };
}
const add = (headers, body) => call(today.createItem, headers, { project: "actex", title: "Ask Sue", ...body });
const forLana = async () => (await add(ANDREW, { owner: "lana" })).item.id;

test("the projects credential gets 403 on every route, a wrong token 401", async () => {
  for (const handler of [today.board, today.createItem, today.updateItem, today.finishItem, today.dropItem, today.reopenItem]) {
    const body = handler === today.board ? undefined : {};
    assert.equal((await call(handler, { authorization: "Bearer projects-token" }, body, { id: randomUUID() })).status, 403);
    assert.equal((await call(handler, as("nobody"), body, { id: randomUUID() })).status, 401);
  }
});

test("a line for Lana is pinned on the board, and appears once", async () => {
  const first = await add(ANDREW, { owner: "lana", note: "Refund or fix the status?" });
  assert.equal(first.status, 201);
  assert.equal(first.item.owner.slug, "lana");
  const again = await add(WREN, { owner: "lana", title: "  ask SUE " });
  assert.equal(again.status, 409);
  assert.match(again.error, new RegExp(`Lana already has this open: ${first.item.id}`));
  const board = await call(today.board, LANA);
  assert.deepEqual(board.lana.map((item) => item.note), ["Refund or fix the status?"]);
});

test("the same title is fine in another project, for another owner, or once the first is closed", async () => {
  const id = await forLana();
  assert.equal((await add(ANDREW, { owner: "lana", project: "poetry-club" })).status, 201);
  assert.equal((await add(ANDREW, {})).status, 201);
  assert.equal((await call(today.finishItem, LANA, {}, { id })).status, 200);
  assert.equal((await add(ANDREW, { owner: "lana" })).status, 201);
  assert.equal((await call(today.reopenItem, LANA, {}, { id })).status, 409);
});

test("the owner defaults to the caller; a handle works; unknown or inactive names are refused", async () => {
  assert.equal((await add(WREN, {})).item.owner.slug, "wren-actex");
  assert.equal((await add(WREN, { owner: "@andrew" })).item.owner.slug, "andrew-claude");
  assert.equal((await add(WREN, { owner: "old-bot" })).status, 404);
  assert.equal((await add(WREN, { project: "nope" })).status, 404);
  assert.equal((await add(WREN, { project: "gone" })).status, 409);
});

test("an agent's tick needs evidence; Lana's does not", async () => {
  const { item } = await add(ANDREW, {});
  assert.equal((await call(today.finishItem, ANDREW, {}, item)).status, 400);
  assert.equal((await call(today.finishItem, ANDREW, { evidence: "  " }, item)).status, 400);
  const done = await call(today.finishItem, ANDREW, { evidence: "commit 6714b2e" }, item);
  assert.deepEqual([done.item.status, done.item.evidence, done.item.closed_by.handle], ["done", "commit 6714b2e", "andrew"]);
  assert.equal((await call(today.finishItem, LANA, {}, { id: await forLana() })).item.status, "done");
});

test("only the owner or Lana ticks: nobody ticks Lana's line for her", async () => {
  const id = await forLana();
  assert.equal((await call(today.finishItem, ANDREW, { evidence: "she said so" }, { id })).status, 403);
  assert.equal((await call(today.updateItem, WREN, { note: "x" }, { id })).status, 403);
  assert.equal((await call(today.dropItem, WREN, { reason: "x" }, { id })).status, 403);
  const { item } = await add(WREN, {});
  assert.equal((await call(today.finishItem, LANA, {}, item)).status, 200);
});

test("a line leaves Lana's list only by her own hand, even for the agent who wrote it", async () => {
  const id = await forLana();
  assert.equal((await call(today.updateItem, ANDREW, { owner: "andrew" }, { id })).status, 403);
  assert.equal((await call(today.dropItem, ANDREW, { reason: "never mind" }, { id })).status, 403);
  assert.equal((await call(today.updateItem, ANDREW, { owner: "lana", title: "Ask Sue twice" }, { id })).status, 200);
  assert.deepEqual((await call(today.board, LANA)).lana.map((item) => item.id), [id]);
  assert.equal((await call(today.updateItem, LANA, { owner: "wren" }, { id })).item.owner.handle, "wren");
});

test("archiving a project hides the team's lines there, never Lana's", async () => {
  const id = await forLana();
  await add(WREN, {});
  tables.projects[0].status = "archived";
  const board = await call(today.board, LANA);
  assert.deepEqual([board.lana.map((item) => item.id), board.team.length], [[id], 0]);
  assert.equal(board.lana[0].project.slug, "actex");
  assert.equal((await call(today.finishItem, LANA, {}, { id })).status, 200);
});

test("the creator edits the note on Lana's line; a drop needs a reason and stays visible", async () => {
  const id = await forLana();
  assert.equal((await call(today.updateItem, ANDREW, { note: "Sue answered: refund it" }, { id })).item.note, "Sue answered: refund it");
  assert.equal((await call(today.updateItem, ANDREW, {}, { id })).status, 400);
  assert.equal((await call(today.dropItem, LANA, {}, { id })).status, 400);
  assert.equal((await call(today.dropItem, LANA, { reason: "Already booked on 1282622" }, { id })).item.status, "dropped");
  const board = await call(today.board, LANA);
  assert.deepEqual(board.lana_closed_today.map((item) => item.evidence), ["Already booked on 1282622"]);
});

test("reopen clears the closed fields; closed lines can't be edited; repeats change nothing", async () => {
  const { item } = await add(ANDREW, {});
  const first = await call(today.finishItem, ANDREW, { evidence: "one" }, item);
  assert.equal((await call(today.finishItem, ANDREW, { evidence: "two" }, item)).item.evidence, "one");
  assert.equal((await call(today.dropItem, ANDREW, { reason: "no" }, item)).status, 409);
  assert.equal((await call(today.updateItem, ANDREW, { note: "late" }, item)).status, 409);
  assert.ok(first.item.closed_at);
  const { item: open } = await call(today.reopenItem, ANDREW, {}, item);
  assert.deepEqual([open.status, open.evidence, open.closed_by, open.closed_at], ["open", null, null, null]);
});

test("a change that lost a race is refused, not overwritten", async () => {
  const { item } = await add(ANDREW, {});
  beforePatch = () => { tables.today_items[0].status = "done"; };
  assert.equal((await call(today.dropItem, ANDREW, { reason: "no" }, item)).status, 409);
  assert.equal(tables.today_items[0].status, "done");
});

test("a retried add is the same line; the same id with other content is refused", async () => {
  const body = { client_request_id: "retry-0001" };
  const first = await add(ANDREW, body);
  const again = await add(ANDREW, body);
  assert.deepEqual([again.status, again.created, again.item.id], [200, false, first.item.id]);
  assert.equal((await add(ANDREW, { ...body, title: "Else" })).status, 409);
});

test("the board shows open lines and today's closed ones, filtered by project", async () => {
  const { item: early } = await add(WREN, { title: "yesterday" });
  const { item: late } = await add(WREN, { title: "today" });
  await add(WREN, { title: "a poem", project: "poetry-club" });
  for (const item of [early, late]) await call(today.finishItem, WREN, { evidence: "ok" }, item);
  tables.today_items.find((row) => row.id === early.id).closed_at = "2026-12-28T04:59:59.000Z";
  tables.today_items.find((row) => row.id === late.id).closed_at = DAY_START;
  const board = await call(today.board, ANDREW);
  assert.deepEqual(board.team.map((entry) => entry.owner.handle), ["wren"]);
  assert.deepEqual(board.team[0].open.map((item) => item.title), ["a poem"]);
  assert.deepEqual(board.team[0].closed_today.map((item) => item.title), ["today"]);
  assert.deepEqual(board.projects.map((project) => project.slug), ["actex", "poetry-club"]);
  const actex = await call(today.board, ANDREW, undefined, { query: "?project=actex" });
  assert.deepEqual([actex.team[0].open.length, actex.team[0].closed_today.length], [0, 1]);
});

test("bad input is a 400", async () => {
  for (const body of [{ title: " " }, { title: "x".repeat(201) }, { note: "x".repeat(2001) }, { link: "x".repeat(501) }, { due: "today" }, { client_request_id: "x" }]) {
    assert.equal((await add(ANDREW, body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await call(today.finishItem, LANA, {}, { id: "nope" })).status, 400);
  assert.equal((await call(today.finishItem, LANA, {}, { id: randomUUID() })).status, 404);
});
