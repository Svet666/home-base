// Projects API (Home Base v2, slice 1) against an in-memory PostgREST stand-in.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";

// Resolve the app's "@/..." alias and "next/server" the way Next.js does.
const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@/")) {
      const target = new URL(specifier.slice(2), root).href;
      return next(/\.[cm]?[jt]s$/.test(target) ? target : target + ".ts", context);
    }
    if (specifier === "next/server") return next("next/server.js", context);
    return next(specifier, context);
  },
});

const hash = (value) => createHash("sha256").update(value).digest("hex");
process.env.SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SECRET_KEY = "sb_secret_test";
process.env.HOME_BASE_PROJECTS_TOKEN_HASH = hash("projects-token");

const api = await import("../lib/projects/handlers.ts");
const core = await import("../lib/projects/core.ts");
const messagesRoute = await import("../app/api/messages/route.ts");
const { NextRequest } = await import("next/server.js");

// ---------- in-memory PostgREST ----------

const UNIQUE = {
  agents: [["id"], ["slug"]],
  messages: [["id"]],
  projects: [["id"], ["slug"]],
  conversations: [["id"]],
  conversation_projects: [["conversation_id", "project_id"]],
  conversation_messages: [["conversation_id", "message_id"], ["conversation_id", "position"]],
  message_projects: [["project_id", "message_id"]],
  project_artifacts: [["id"], ["request_id"], ["supersedes_id"]],
};
let tables;
let clock;
let requests;
let rpcResult;

function seed() {
  clock = 0;
  requests = [];
  rpcResult = undefined;
  tables = {
    agents: [
      { id: "agent-lana", slug: "lana", handle: "lana", display_name: "Lana", token_hash: hash("lana-token"), active: true },
      { id: "agent-andrew", slug: "andrew-claude", handle: "andrew", display_name: "Andrew", token_hash: hash("andrew-token"), active: true },
    ],
    messages: Array.from({ length: 6 }, (_, index) => ({
      id: index + 1, delivery_order: index + 1, agent_id: "agent-lana", body: `Room message ${index + 1}`,
      created_at: `2026-12-20T10:0${index}:00Z`, recipients: [], addressing: "none", auth_method: "bearer",
      reply_to: null, context_preference: null, expires_at: null,
    })),
    projects: [], conversations: [], conversation_projects: [], conversation_messages: [],
    message_projects: [], project_artifacts: [],
  };
}

const DEFAULTS = {
  projects: () => ({ id: randomUUID(), description: null, status: "active" }),
  conversations: () => ({ id: randomUUID(), summary: null, status: "open", parent_conversation_id: null }),
  conversation_messages: () => ({ position: null }),
  message_projects: () => ({ tag_type: null }),
  project_artifacts: () => ({ id: randomUUID(), conversation_id: null, source_message_id: null, supersedes_id: null }),
};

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

const compare = (a, b) => (typeof a === "number" ? a - Number(b) : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);

function matches(row, column, condition) {
  const value = row[column];
  const [op, ...rest] = condition.split(".");
  const arg = rest.join(".");
  if (op === "eq") return value !== null && value !== undefined && String(value) === arg;
  if (op === "gt") return compare(value, arg) > 0;
  if (op === "lt") return compare(value, arg) < 0;
  if (op === "is") return String(value) === arg;
  if (op === "in") return arg.slice(1, -1).split(",").includes(String(value));
  if (op === "ilike") return String(value).toLowerCase().includes(arg.replaceAll("*", "").toLowerCase());
  throw new Error(`mock: unsupported filter ${column}=${condition}`);
}

const CONTROL = new Set(["select", "order", "limit", "offset", "on_conflict"]);
function filtered(table, params) {
  return tables[table].filter((row) => [...params].every(([key, condition]) => {
    if (CONTROL.has(key)) return true;
    if (key === "or") return splitTop(condition.slice(1, -1)).some((part) => {
      const [column, ...rest] = part.split(".");
      return matches(row, column, rest.join("."));
    });
    return matches(row, key, condition);
  }));
}

function project(table, row, select) {
  if (!select || select === "*") return { ...row };
  const out = {};
  for (const field of splitTop(select)) {
    const embed = field.match(/^(\w+):(\w+)\((.*)\)$/);
    if (embed) {
      const [, alias, target, columns] = embed;
      const foreign = tables[target].find((candidate) => candidate.id === row[`${target.slice(0, -1)}_id`]);
      out[alias] = foreign ? project(target, foreign, columns) : null;
    } else if (field === "*") Object.assign(out, row);
    else out[field] = row[field];
  }
  return out;
}

function conflict(table, row, ignoring) {
  return (UNIQUE[table] ?? []).some((columns) => {
    if (columns.some((column) => row[column] === null || row[column] === undefined)) return false;
    return tables[table].some((other) => other !== ignoring && columns.every((column) => String(other[column]) === String(row[column])));
  });
}

const reply = (status, value) => new Response(value === undefined ? "" : JSON.stringify(value), { status });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  assert.equal(url.origin, "https://db.test");
  const table = url.pathname.replace("/rest/v1/", "");
  const params = url.searchParams;
  const method = init.method ?? "GET";
  const prefer = init.headers?.prefer ?? "";
  requests.push({ method, table, params: Object.fromEntries(params) });
  if (table === "rpc/projects_reply") {
    requests.at(-1).body = JSON.parse(init.body);
    return reply(rpcResult?.status ?? 200, rpcResult?.body ?? {
      id: "7", created: true, conversation_id: JSON.parse(init.body).p_conversation_id,
      recipients: [], addressing: "none",
    });
  }
  if (!tables[table]) return reply(404, { message: "no table" });

  if (method === "GET") {
    let rows = filtered(table, params);
    const order = params.get("order");
    if (order) {
      const keys = order.split(",").map((part) => part.split("."));
      rows = [...rows].sort((a, b) => {
        for (const [column, direction] of keys) {
          const result = compare(a[column], b[column]);
          if (result) return direction === "desc" ? -result : result;
        }
        return 0;
      });
    }
    const offset = Number(params.get("offset") ?? 0);
    rows = rows.slice(offset, params.has("limit") ? offset + Number(params.get("limit")) : undefined);
    return reply(200, rows.map((row) => project(table, row, params.get("select"))));
  }

  if (method === "POST") {
    const body = JSON.parse(init.body);
    const incoming = Array.isArray(body) ? body : [body];
    const ignore = prefer.includes("resolution=ignore-duplicates");
    const created = [];
    for (const item of incoming) {
      const stamp = new Date(Date.UTC(2026, 11, 20, 12, 0, clock++)).toISOString();
      const row = { ...(DEFAULTS[table]?.() ?? {}), created_at: stamp, updated_at: stamp, ...item };
      if (conflict(table, row)) {
        if (ignore) continue;
        return reply(409, { code: "23505", message: "duplicate key" });
      }
      created.push(row);
    }
    tables[table].push(...created);
    return prefer.includes("return=representation") ? reply(201, created.map((row) => ({ ...row }))) : reply(201);
  }

  if (method === "PATCH") {
    const patch = JSON.parse(init.body);
    const rows = filtered(table, params);
    for (const row of rows) Object.assign(row, patch);
    return reply(200, rows.map((row) => ({ ...row })));
  }

  if (method === "DELETE") {
    const rows = filtered(table, params);
    tables[table] = tables[table].filter((row) => !rows.includes(row));
    return reply(200, rows.map((row) => ({ ...row })));
  }
  return reply(405);
};

// ---------- request helpers ----------

const AGENT = { authorization: "Bearer lana-token", "x-agent-id": "lana" };
const PROJECTS = { authorization: "Bearer projects-token" };

async function call(handler, { method = "GET", path = "/api/x", headers = AGENT, body, params = {} } = {}) {
  const request = new Request("https://home.test" + path, {
    method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await handler(request, params);
  return { status: response.status, body: await response.json() };
}

async function makeProject(slug = "woodland", headers = AGENT) {
  const result = await call(api.createProject, { method: "POST", headers, body: { slug, title: `Project ${slug}` } });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body.project;
}

const artifact = (overrides = {}) => ({
  title: "Sticker notes", format: "markdown", body: "# Porcupine\nMink and Waffle.", request_id: "save-0001", ...overrides,
});

beforeEach(() => {
  seed();
  core.resetRateLimits();
});

// ---------- auth ----------

test("both credential kinds can use projects; bad credentials cannot", async () => {
  await makeProject("woodland", AGENT);
  await makeProject("waffle-identity", PROJECTS);
  const listed = await call(api.listProjects, { headers: PROJECTS });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.projects.map((p) => p.slug), ["waffle-identity", "woodland"]);
  assert.equal(tables.projects.find((p) => p.slug === "woodland").created_by, "lana");
  assert.equal(tables.projects.find((p) => p.slug === "waffle-identity").created_by, "projects:nyx");

  assert.equal((await call(api.listProjects, { headers: {} })).status, 401);
  assert.equal((await call(api.listProjects, { headers: { authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await call(api.listProjects, { headers: { authorization: "Bearer andrew-token", "x-agent-id": "lana" } })).status, 401);
  assert.equal((await call(api.listProjects, { path: "/api/projects?agent_id=andrew-claude", headers: { authorization: "Bearer andrew-token" } })).status, 200);
});

test("the projects token is disabled when its hash is not configured", async () => {
  const saved = process.env.HOME_BASE_PROJECTS_TOKEN_HASH;
  delete process.env.HOME_BASE_PROJECTS_TOKEN_HASH;
  try {
    assert.equal((await call(api.listProjects, { headers: PROJECTS })).status, 401);
  } finally {
    process.env.HOME_BASE_PROJECTS_TOKEN_HASH = saved;
  }
});

test("the projects token cannot read or post the raw room via /api/messages", async () => {
  const read = await messagesRoute.GET(new NextRequest("https://home.test/api/messages?agent_id=lana", { headers: PROJECTS }));
  assert.equal(read.status, 401);
  const readNoAgent = await messagesRoute.GET(new NextRequest("https://home.test/api/messages", { headers: PROJECTS }));
  assert.equal(readNoAgent.status, 401);
  const post = await messagesRoute.POST(new NextRequest("https://home.test/api/messages", {
    method: "POST", headers: { ...PROJECTS, "content-type": "application/json" },
    body: JSON.stringify({ agent_id: "lana", body: "hello", client_request_id: "projects-post-1" }),
  }));
  assert.equal(post.status, 401);
  assert.equal(tables.messages.length, 6);
  // The room itself still works for agents.
  const agentRead = await messagesRoute.GET(new NextRequest("https://home.test/api/messages?agent_id=lana", { headers: { authorization: "Bearer lana-token" } }));
  assert.equal(agentRead.status, 200);
});

test("the projects token sees only tagged or mapped messages", async () => {
  await makeProject("woodland");
  // Untagged: hidden from the projects token, readable by an agent.
  const hidden = await call(api.getMessage, { headers: PROJECTS, params: { id: "2" } });
  assert.equal(hidden.status, 404);
  assert.match(hidden.body.error, /not shared/);
  assert.equal((await call(api.getMessage, { params: { id: "2" } })).status, 200);
  // It cannot widen its own view by tagging or mapping an unshared message.
  const sneakTag = await call(api.tagMessage, { method: "POST", headers: PROJECTS, body: { project: "woodland", message_id: 2 } });
  assert.equal(sneakTag.status, 404);
  assert.equal(tables.message_projects.length, 0);
  const conversation = (await call(api.createConversation, { method: "POST", headers: PROJECTS, body: { title: "Card design" } })).body.conversation;
  const sneakMap = await call(api.mapMessages, { method: "POST", headers: PROJECTS, params: { id: conversation.id }, body: { message_ids: [3] } });
  assert.equal(sneakMap.status, 404);
  const sneakSource = await call(api.saveArtifact, { method: "POST", headers: PROJECTS, params: { slug: "woodland" }, body: artifact({ source_message_id: 4 }) });
  assert.equal(sneakSource.status, 404);

  // An agent tags message 2 and maps message 3: now both are shared.
  const tagged = await call(api.tagMessage, { method: "POST", body: { project: "woodland", message_id: 2, tag_type: "decision" } });
  assert.equal(tagged.status, 201);
  assert.equal((await call(api.mapMessages, { method: "POST", params: { id: conversation.id }, body: { message_ids: [3] } })).status, 200);
  const shared = await call(api.getMessage, { headers: PROJECTS, params: { id: "2" } });
  assert.equal(shared.status, 200);
  assert.equal(shared.body.message.body, "Room message 2");
  assert.equal(shared.body.projects[0].slug, "woodland");
  assert.equal((await call(api.getMessage, { headers: PROJECTS, params: { id: "3" } })).status, 200);
  assert.equal((await call(api.getMessage, { headers: PROJECTS, params: { id: "5" } })).status, 404);

  const context = await call(api.getProjectContext, { headers: PROJECTS, params: { slug: "woodland" } });
  assert.equal(context.status, 200);
  assert.deepEqual(context.body.messages.map((m) => [m.id, m.tag_type]), [[2, "decision"]]);
});

test("untag and unmap remove only the curation, never the message", async () => {
  await makeProject("woodland");
  await call(api.tagMessage, { method: "POST", body: { project: "woodland", message_id: 4 } });
  const conversation = (await call(api.createConversation, { method: "POST", body: { title: "Soundtrack", projects: ["woodland"] } })).body.conversation;
  await call(api.mapMessages, { method: "POST", params: { id: conversation.id }, body: { message_ids: [5] } });

  const untag = await call(api.untagMessage, { method: "DELETE", headers: PROJECTS, body: { project: "woodland", message_id: 4 } });
  assert.deepEqual(untag.body, { removed: true, message_deleted: false });
  const unmap = await call(api.unmapMessages, { method: "DELETE", headers: PROJECTS, params: { id: conversation.id }, body: { message_ids: [5] } });
  assert.deepEqual(unmap.body.removed, ["5"]);

  assert.equal(tables.messages.length, 6);
  assert.ok(tables.messages.some((m) => m.id === 4 && m.body === "Room message 4"));
  assert.ok(tables.messages.some((m) => m.id === 5));
  assert.equal(requests.filter((r) => r.table === "messages" && r.method !== "GET").length, 0);
  // Future retrieval changes: the projects token can no longer see them; agents still can.
  assert.equal((await call(api.getMessage, { headers: PROJECTS, params: { id: "4" } })).status, 404);
  assert.equal((await call(api.getMessage, { params: { id: "4" } })).status, 200);
  const context = await call(api.getProjectContext, { params: { slug: "woodland" } });
  assert.deepEqual(context.body.messages, []);
});

test("conversations read mapped messages in delivery order with a cursor", async () => {
  await makeProject("woodland");
  const created = await call(api.createConversation, { method: "POST", headers: PROJECTS, body: { title: "Card", projects: ["woodland"] } });
  assert.equal(created.status, 201);
  const id = created.body.conversation.id;
  const mapped = await call(api.mapMessages, { method: "POST", params: { id }, body: { message_ids: [5, 1, 3] } });
  assert.deepEqual(mapped.body.added, ["5", "1", "3"]);
  const again = await call(api.mapMessages, { method: "POST", params: { id }, body: { message_ids: [3] } });
  assert.deepEqual(again.body, { conversation_id: id, added: [], already_mapped: ["3"] });

  const first = await call(api.readConversation, { headers: PROJECTS, path: "/api/conversations/x?limit=2", params: { id } });
  assert.deepEqual(first.body.messages.map((m) => m.id), [1, 3]);
  assert.equal(first.body.has_more, true);
  assert.equal(first.body.projects[0].slug, "woodland");
  const second = await call(api.readConversation, { headers: PROJECTS, path: `/api/conversations/x?limit=2&after=${first.body.next_cursor}`, params: { id } });
  assert.deepEqual(second.body.messages.map((m) => m.id), [5]);
  assert.equal(second.body.has_more, false);

  const listed = await call(api.listConversations, { headers: PROJECTS, path: "/api/conversations?project=woodland" });
  assert.deepEqual(listed.body.conversations.map((c) => c.id), [id]);
  const context = await call(api.getProjectContext, { headers: PROJECTS, params: { slug: "woodland" } });
  assert.deepEqual(context.body.conversations.map((c) => c.id), [id]);
  assert.equal((await call(api.readConversation, { params: { id: "not-a-uuid" } })).status, 400);
  assert.equal((await call(api.readConversation, { params: { id: randomUUID() } })).status, 404);
});

// ---------- artifacts ----------

test("saving an artifact is idempotent and a reused request_id with a new payload is rejected", async () => {
  await makeProject("woodland");
  const first = await call(api.saveArtifact, { method: "POST", headers: PROJECTS, params: { slug: "woodland" }, body: artifact() });
  assert.equal(first.status, 201);
  assert.equal(first.body.created, true);
  assert.equal(first.body.artifact.body, undefined);
  assert.equal(first.body.artifact.request_hash, undefined);

  const retry = await call(api.saveArtifact, { method: "POST", headers: PROJECTS, params: { slug: "woodland" }, body: artifact() });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.created, false);
  assert.equal(retry.body.artifact.id, first.body.artifact.id);

  const changed = await call(api.saveArtifact, { method: "POST", headers: PROJECTS, params: { slug: "woodland" }, body: artifact({ body: "Different text" }) });
  assert.equal(changed.status, 409);
  const otherCaller = await call(api.saveArtifact, { method: "POST", headers: AGENT, params: { slug: "woodland" }, body: artifact() });
  assert.equal(otherCaller.status, 409);
  assert.equal(tables.project_artifacts.length, 1);

  const exact = await call(api.getArtifact, { headers: PROJECTS, params: { id: first.body.artifact.id } });
  assert.equal(exact.body.artifact.body, "# Porcupine\nMink and Waffle.");
  assert.equal(exact.body.artifact.project, "woodland");
  assert.equal(exact.body.artifact.request_hash, undefined);

  const list = await call(api.listArtifacts, { headers: PROJECTS, params: { slug: "woodland" } });
  assert.equal(list.body.artifacts.length, 1);
  assert.equal(list.body.artifacts[0].body, undefined);
});

test("a correction supersedes once, within the same project", async () => {
  await makeProject("woodland");
  await makeProject("waffle-identity");
  const v1 = (await call(api.saveArtifact, { method: "POST", params: { slug: "woodland" }, body: artifact() })).body.artifact;
  const v2 = await call(api.saveArtifact, { method: "POST", params: { slug: "woodland" },
    body: artifact({ request_id: "save-0002", body: "# Porcupine\nMink, Waffle and a wish.", supersedes_id: v1.id }) });
  assert.equal(v2.status, 201);

  const list = await call(api.listArtifacts, { params: { slug: "woodland" } });
  const byId = new Map(list.body.artifacts.map((a) => [a.id, a]));
  assert.equal(byId.get(v1.id).superseded_by, v2.body.artifact.id);
  assert.equal(byId.get(v1.id).latest, false);
  assert.equal(byId.get(v2.body.artifact.id).latest, true);
  const latest = await call(api.listArtifacts, { path: "/api/projects/woodland/artifacts?latest_only=true", params: { slug: "woodland" } });
  assert.deepEqual(latest.body.artifacts.map((a) => a.id), [v2.body.artifact.id]);
  // The original stays readable and exact.
  const original = await call(api.getArtifact, { params: { id: v1.id } });
  assert.equal(original.body.artifact.body, "# Porcupine\nMink and Waffle.");
  assert.equal(original.body.artifact.superseded_by, v2.body.artifact.id);

  const fork = await call(api.saveArtifact, { method: "POST", params: { slug: "woodland" }, body: artifact({ request_id: "save-0003", body: "fork", supersedes_id: v1.id }) });
  assert.equal(fork.status, 409);
  const crossProject = await call(api.saveArtifact, { method: "POST", params: { slug: "waffle-identity" }, body: artifact({ request_id: "save-0004", supersedes_id: v2.body.artifact.id }) });
  assert.equal(crossProject.status, 400);
  assert.equal(tables.project_artifacts.length, 2);
});

test("artifact and request bounds give clear 4xx errors", async () => {
  await makeProject("woodland");
  const save = (body, headers = AGENT) => call(api.saveArtifact, { method: "POST", headers, params: { slug: "woodland" }, body });
  assert.equal((await save(artifact({ body: "x".repeat(api.ARTIFACT_MAX_CHARS + 1) }))).status, 413);
  assert.equal((await save(artifact({ format: "json", body: "{not json" }))).status, 400);
  assert.equal((await save(artifact({ format: "pdf" }))).status, 400);
  assert.equal((await save(artifact({ request_id: "short" }))).status, 400);
  assert.equal((await save(artifact({ extra: 1 }))).status, 400);
  assert.equal((await call(api.saveArtifact, { method: "POST", params: { slug: "nope" }, body: artifact() })).status, 404);
  const huge = await call(api.createProject, { method: "POST", body: JSON.stringify({ slug: "big", title: "x".repeat(300 * 1024) }) });
  assert.equal(huge.status, 413);
  assert.equal((await call(api.createProject, { method: "POST", body: "not json" })).status, 400);
  assert.equal((await call(api.createProject, { method: "POST", body: { slug: "Bad Slug", title: "x" } })).status, 400);
  assert.equal((await call(api.createProject, { method: "POST", body: { slug: "woodland", title: "again" } })).status, 409);
  assert.equal((await call(api.tagMessage, { method: "POST", body: { project: "woodland", message_id: 99 } })).status, 404);
  assert.equal((await call(api.tagMessage, { method: "POST", body: { project: "woodland", message_id: 1, tag_type: "vibe" } })).status, 400);
  assert.equal((await call(api.listProjects, { path: "/api/projects?limit=500" })).status, 400);
});

test("writes are rate limited per credential", async () => {
  for (let i = 0; i < 60; i++) core.rateLimit({ kind: "projects", label: "projects" }, "write", 1000);
  assert.throws(() => core.rateLimit({ kind: "projects", label: "projects" }, "write", 1000), (error) => error.status === 429);
  core.rateLimit({ kind: "agent", agentUuid: "a", slug: "lana", label: "lana" }, "write", 1000);
  core.rateLimit({ kind: "projects", label: "projects" }, "write", 62_000);
});

test("Nyx can plan and curate visible material but cannot share guessed private IDs", async () => {
  const project = await makeProject("nyx-plan", PROJECTS);
  assert.equal((await call(api.updateProject, { method: "PATCH", headers: PROJECTS,
    params: { slug: "nyx-plan" }, body: { description: "A vision", status: "paused" } })).status, 200);
  const conv = await call(api.createConversation, { method: "POST", headers: PROJECTS,
    body: { title: "Design", projects: [project.slug] } });
  assert.equal(conv.status, 201);
  const params = { id: conv.body.conversation.id };
  assert.equal((await call(api.updateConversation, { method: "PATCH", headers: PROJECTS,
    params, body: { summary: "The plan" } })).status, 200);
  const tag = (message_id, headers = PROJECTS) => call(api.tagMessage, { method: "POST", headers,
    body: { project: "nyx-plan", message_id } });
  assert.equal((await tag(1)).status, 404);
  assert.equal((await call(api.mapMessages, { method: "POST", headers: PROJECTS, params, body: { message_ids: [1] } })).status, 404);
  await tag(1, AGENT); // A room participant shares the source first.
  assert.equal((await call(api.mapMessages, { method: "POST", headers: PROJECTS, params, body: { message_ids: [1] } })).status, 200);
  const other = await makeProject("nyx-other", PROJECTS);
  assert.equal((await call(api.tagMessage, { method: "POST", headers: PROJECTS,
    body: { project: other.slug, message_id: 1, tag_type: "decision" } })).status, 201);
  assert.equal((await call(api.untagMessage, { method: "DELETE", headers: PROJECTS,
    body: { project: other.slug, message_id: 6 } })).status, 404);
  assert.equal((await call(api.unmapMessages, { method: "DELETE", headers: PROJECTS,
    params, body: { message_ids: [6] } })).status, 404);
  assert.equal(tables.messages.length, 6);
});

const replyParams = { id: "11111111-2222-4333-8444-555555555555" };
const replyBody = { reply_to: "9223372036854775807", body: "  Exact text\n@Andrew  ", request_id: "nyx-reply-0001" };
const postReply = (body = replyBody, headers = PROJECTS, params = replyParams) => call(api.reply, {
  method: "POST", headers, params, body,
});

test("reply is projects-only and passes exact text and bigint IDs to the transaction", async () => {
  assert.equal((await postReply(replyBody, AGENT)).status, 403);
  assert.equal((await postReply(replyBody, {})).status, 401);
  assert.equal((await postReply(replyBody, { authorization: "Bearer wrong" })).status, 401);
  assert.equal(requests.filter((r) => r.table === "rpc/projects_reply").length, 0);
  const saved = await postReply();
  assert.equal(saved.status, 201);
  assert.equal(saved.body.id, "7");
  assert.deepEqual(requests.at(-1).body, {
    p_conversation_id: replyParams.id, p_reply_to: replyBody.reply_to,
    p_body: replyBody.body, p_request_id: replyBody.request_id,
  });
  rpcResult = { status: 200, body: { ...saved.body, created: false } };
  assert.equal((await postReply()).status, 200);
  const original = process.env.HOME_BASE_PROJECTS_TOKEN_HASH;
  delete process.env.HOME_BASE_PROJECTS_TOKEN_HASH;
  try { assert.equal((await postReply()).status, 401); }
  finally { process.env.HOME_BASE_PROJECTS_TOKEN_HASH = original; }
});

test("reply validates shape and bounds before reaching the transaction", async () => {
  for (const patch of [
    { body: " \t\r\n" }, { body: "x".repeat(2001) }, { body: "bad\0text" }, { body: null }, { request_id: "short" },
    { reply_to: "0" }, { reply_to: "9223372036854775808" }, { reply_to: Number.MAX_SAFE_INTEGER + 1 },
    { agent_id: "nyx-chatgpt" }, { extra: true },
  ]) assert.equal((await postReply({ ...replyBody, ...patch })).status, 400);
  assert.equal((await postReply(replyBody, PROJECTS, { id: "invalid" })).status, 400);
  assert.equal(requests.length, 0);
});

test("reply maps database business errors, supplies retry timing and hides internals", async () => {
  for (const [code, status] of [["PT400", 400], ["PT404", 404], ["PT409", 409], ["PT429", 429], ["PT503", 503], ["XX000", 503]]) {
    rpcResult = { status: 400, body: { code, message: "private backend detail", details: '{"retry_after":321}' } };
    const response = await api.reply(new Request("https://home.test/api/x", {
      method: "POST", headers: { ...PROJECTS, "content-type": "application/json" }, body: JSON.stringify(replyBody),
    }), replyParams);
    assert.equal(response.status, status);
    if (status === 429) assert.equal(response.headers.get("retry-after"), "321");
    assert.doesNotMatch(await response.text(), /private backend/);
  }
});

// Defensive only: shipped inheritance skips a full conversation and never raises PT409.
test("legacy room route still reports a database PT409 as 409, not as a retry", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).pathname === "/rest/v1/messages" && init?.method === "POST") {
      return reply(409, { code: "PT409", message: "capacity" });
    }
    return original(input, init);
  };
  try {
    const response = await messagesRoute.POST(new NextRequest("https://home.test/api/messages", {
      method: "POST", headers: { authorization: "Bearer lana-token", "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "lana", body: "A reply", reply_to: 1, client_request_id: "room-inherit-001" }),
    }));
    assert.equal(response.status, 409);
    assert.equal(tables.messages.length, 6);
  } finally { globalThis.fetch = original; }
});

test("mapping tells a full conversation (PT409) apart from a used position (23505)", async () => {
  const conv = await call(api.createConversation, { method: "POST", body: { title: "Races" } });
  const original = globalThis.fetch;
  for (const [code, pattern] of [["PT409", /at most 500 messages/], ["23505", /position is already used/]]) {
    globalThis.fetch = async (input, init) => {
      if (new URL(String(input)).pathname === "/rest/v1/conversation_messages" && init?.method === "POST") {
        return reply(409, { code, message: "database detail" });
      }
      return original(input, init);
    };
    try {
      const mapped = await call(api.mapMessages, { method: "POST", params: { id: conv.body.conversation.id }, body: { message_ids: [3], position: 1 } });
      assert.equal(mapped.status, 409);
      assert.match(mapped.body.error, pattern);
    } finally { globalThis.fetch = original; }
  }
});

test("project mapping and artifact provenance preserve large message IDs", async () => {
  const highId = "9223372036854775807";
  tables.messages.push({ ...tables.messages[0], id: highId });
  await makeProject();
  await call(api.tagMessage, { method: "POST", body: { project: "woodland", message_id: highId } });
  const conv = await call(api.createConversation, { method: "POST", body: { title: "Big IDs" } });
  const mapped = await call(api.mapMessages, { method: "POST", headers: PROJECTS,
    params: { id: conv.body.conversation.id }, body: { message_ids: [highId] } });
  assert.equal(mapped.status, 200);
  assert.equal(tables.conversation_messages[0].message_id, highId);
  const saved = await call(api.saveArtifact, { method: "POST", headers: PROJECTS,
    params: { slug: "woodland" }, body: artifact({ source_message_id: highId }) });
  assert.equal(saved.status, 201);
  assert.equal(tables.project_artifacts[0].source_message_id, highId);
});
