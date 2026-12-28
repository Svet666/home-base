// Today board handlers (Home Base slice 4). Contract: docs/today-board-contract.md.
//
// One shared list. Every line has a project and an owner. Lana's open lines stay pinned until she
// ticks them, and an item appears once: a second open line with the same title, owner and project
// is refused by the database (today_items_one_open_title), not only here.
//
// Who: room agents (and Lana) with agent_id + bearer token, through the house's route(), so the
// scoped projects credential gets 403 and "last seen" works the same way. Nothing is ever deleted.
import { HttpError, json, onlyFields, rest, select, sha256, slug, text, uuid, type Caller, type Db } from "@/lib/projects/core";
import { route, rpc } from "@/lib/house/handlers";
import { chars, note, requestId, timeZone, title } from "@/lib/house/validate";

type AgentCaller = Extract<Caller, { kind: "agent" }>;
type AgentRow = { id: string; slug: string; handle: string; display_name: string; active: boolean };
type ProjectRow = { id: string; slug: string; title: string; status: string };
type People = { agents: AgentRow[]; projects: ProjectRow[] };

const LANA = "lana";
const DAY_MS = 86_400_000;
const COLUMNS = "id,project_id,owner_id,created_by_id,title,note,link,status,closed_by_id,evidence,closed_at," +
  "client_request_id,request_hash,created_at,updated_at";

const iso = (value: string | null | undefined) => value ? new Date(value).toISOString() : null;
const isLana = (caller: AgentCaller) => caller.slug === LANA;
const has = (body: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(body, key);

// ---------- lookups ----------

async function people(d: Db): Promise<People> {
  const [agents, projects] = await Promise.all([
    select(d, "agents", new URLSearchParams({ select: "id,slug,handle,display_name,active", order: "display_name.asc" })),
    select(d, "projects", new URLSearchParams({ select: "id,slug,title,status", order: "slug.asc" })),
  ]);
  return { agents, projects };
}

function findProject(all: People, value: unknown): ProjectRow {
  const wanted = slug(value, "project");
  const found = all.projects.find((project) => project.slug === wanted);
  if (!found) throw new HttpError(404, "Project not found.");
  if (found.status !== "active") throw new HttpError(409, "That project is not active.");
  return found;
}

/** An owner by slug or by handle: people write "andrew", the slug is "andrew-claude". */
function findOwner(all: People, value: unknown): AgentRow {
  const wanted = slug(typeof value === "string" ? value.replace(/^@/, "") : value, "owner");
  const active = all.agents.filter((agent) => agent.active);
  const found = active.find((agent) => agent.slug === wanted) ?? active.find((agent) => agent.handle === wanted);
  if (!found) throw new HttpError(404, "Owner not found.");
  return found;
}

async function itemById(d: Db, id: string) {
  const rows = await select(d, "today_items", new URLSearchParams({ id: `eq.${id}`, select: COLUMNS, limit: "1" }));
  if (!rows[0]) throw new HttpError(404, "Item not found.");
  return rows[0];
}

// ---------- shapes ----------

function toItem(row: any, all: People, now = Date.now()) {
  const agent = (id: string | null) => {
    const found = all.agents.find((candidate) => candidate.id === id);
    return found ? { slug: found.slug, handle: found.handle, display_name: found.display_name } : null;
  };
  const project = all.projects.find((candidate) => candidate.id === row.project_id);
  return {
    id: row.id,
    project: project ? { slug: project.slug, title: project.title } : null,
    owner: agent(row.owner_id),
    created_by: agent(row.created_by_id),
    title: row.title, note: row.note, link: row.link,
    status: row.status, evidence: row.evidence,
    closed_by: agent(row.closed_by_id), closed_at: iso(row.closed_at),
    created_at: iso(row.created_at), updated_at: iso(row.updated_at),
    age_days: Math.max(0, Math.floor((now - Date.parse(row.created_at)) / DAY_MS)),
  };
}

function shortText(value: unknown, field: string, required: string | null): string | null {
  if (value !== undefined && value !== null && typeof value !== "string") throw new HttpError(400, `${field} must be text.`);
  const trimmed = (value ?? "").toString().trim();
  if (!trimmed && required) throw new HttpError(400, required);
  if (chars(trimmed) > 500) throw new HttpError(400, `${field} is limited to 500 characters.`);
  return trimmed || null;
}

// ---------- writes ----------

type Target = { owner_id: string; project_id: string; title: string };

async function alreadyOpen(d: Db, all: People, target: Target): Promise<never> {
  const rows = await select(d, "today_items", new URLSearchParams({
    owner_id: `eq.${target.owner_id}`, project_id: `eq.${target.project_id}`, status: "eq.open", select: "id,title",
  }));
  const same = rows.find((row) => row.title.trim().toLowerCase() === target.title.trim().toLowerCase());
  const owner = all.agents.find((agent) => agent.id === target.owner_id)?.display_name ?? "That owner";
  throw new HttpError(409, `${owner} already has this open${same ? `: ${same.id}` : ""}. Edit its note instead.`);
}

const isTitleClash = (result: { data: any }) =>
  result.data?.code === "23505" && String(result.data?.message ?? "").includes("today_items_one_open_title");

function dbFailure(result: { data: any }): never {
  if (result.data?.code === "23514") throw new HttpError(400, "The item breaks a board rule.");
  throw new HttpError(503, "Home Base could not save the item.");
}

/** Change one item only if it still has the status we read, so two ticks can't overwrite each other. */
async function change(d: Db, row: any, body: Record<string, unknown>, all: People) {
  const result = await rest(d, `today_items?${new URLSearchParams({
    id: `eq.${row.id}`, status: `eq.${row.status}`, select: COLUMNS,
  })}`, { method: "PATCH", prefer: "return=representation", body });
  if (!result.ok) {
    if (isTitleClash(result)) await alreadyOpen(d, all, { ...row, ...body } as Target);
    dbFailure(result);
  }
  const updated = Array.isArray(result.data) ? result.data[0] : null;
  if (!updated) throw new HttpError(409, "Someone else just changed this item. Read the board again.");
  return updated;
}

function allow(caller: AgentCaller, row: any, who: "owner" | "creator or owner") {
  if (isLana(caller) || row.owner_id === caller.agentUuid) return;
  if (who === "creator or owner" && row.created_by_id === caller.agentUuid) return;
  throw new HttpError(403, `Only the ${who} (or Lana) can do that.`);
}

/** A line leaves Lana's list only by her own hand: nobody else drops it or gives it to another owner. */
function keepOnLanasList(caller: AgentCaller, row: any, all: People) {
  if (isLana(caller) || all.agents.find((agent) => agent.id === row.owner_id)?.slug !== LANA) return;
  throw new HttpError(403, "Only Lana can take a line off her list. Say what changed in its note.");
}

export const createItem = route("write", "seen", async (_request, _params, caller, d, body) => {
  onlyFields(body, ["project", "owner", "title", "note", "link", "client_request_id"]);
  const all = await people(d);
  const project = findProject(all, body.project);
  const fields = {
    project_id: project.id,
    owner_id: body.owner === undefined || body.owner === null ? caller.agentUuid : findOwner(all, body.owner).id,
    title: title(body.title),
    note: note(body.note),
    link: text(body.link, "link", 500, false),
  };
  const clientRequestId = requestId(body.client_request_id);
  const hash = clientRequestId ? sha256(JSON.stringify(fields)) : null;
  const replay = async () => {
    if (!clientRequestId) return null;
    const rows = await select(d, "today_items", new URLSearchParams({
      created_by_id: `eq.${caller.agentUuid}`, client_request_id: `eq.${clientRequestId}`, select: COLUMNS, limit: "1",
    }));
    if (!rows[0]) return null;
    if (rows[0].request_hash !== hash) throw new HttpError(409, "client_request_id was already used for a different item.");
    return json({ item: toItem(rows[0], all), created: false });
  };
  // Before the insert: a retry of a line that is still open would otherwise read as a duplicate title.
  const prior = await replay();
  if (prior) return prior;

  const result = await rest(d, `today_items?select=${COLUMNS}`, {
    method: "POST", prefer: "return=representation",
    body: { ...fields, created_by_id: caller.agentUuid, client_request_id: clientRequestId, request_hash: hash },
  });
  if (!result.ok) {
    if (result.data?.code === "23505") {
      const raced = await replay();
      if (raced) return raced;
      if (isTitleClash(result)) await alreadyOpen(d, all, fields);
    }
    dbFailure(result);
  }
  const row = Array.isArray(result.data) ? result.data[0] : result.data;
  return json({ item: toItem(row, all), created: true }, 201);
});

export const updateItem = route("write", "seen", async (_request, params, caller, d, body) => {
  onlyFields(body, ["title", "note", "link", "project", "owner"]);
  const [all, row] = await Promise.all([people(d), itemById(d, uuid(params.id, "item ID"))]);
  allow(caller, row, "creator or owner");
  if (row.status !== "open") throw new HttpError(409, "This item is closed. Reopen it first.");
  const patch: Record<string, unknown> = {};
  if (has(body, "title")) patch.title = title(body.title);
  if (has(body, "note")) patch.note = note(body.note);
  if (has(body, "link")) patch.link = text(body.link, "link", 500, false);
  if (has(body, "project")) patch.project_id = findProject(all, body.project).id;
  if (has(body, "owner")) {
    patch.owner_id = findOwner(all, body.owner).id;
    if (patch.owner_id !== row.owner_id) keepOnLanasList(caller, row, all);
  }
  if (!Object.keys(patch).length) throw new HttpError(400, "Nothing to change.");
  return json({ item: toItem(await change(d, row, patch, all), all) });
});

const close = (status: "done" | "dropped") => route("write", "seen", async (_request, params, caller, d, body) => {
  const field = status === "done" ? "evidence" : "reason";
  onlyFields(body, [field]);
  const [all, row] = await Promise.all([people(d), itemById(d, uuid(params.id, "item ID"))]);
  allow(caller, row, status === "done" ? "owner" : "creator or owner");
  if (status === "dropped") keepOnLanasList(caller, row, all);
  if (row.status === status) return json({ item: toItem(row, all) });
  if (row.status !== "open") throw new HttpError(409, `This item is already ${row.status}. Reopen it first.`);
  const why = shortText(body[field], field, status === "dropped" ? "reason is required: say why it won't happen."
    : isLana(caller) ? null : "evidence is required: one line on how you know it is done.");
  const updated = await change(d, row, {
    status, evidence: why, closed_by_id: caller.agentUuid, closed_at: new Date().toISOString(),
  }, all);
  return json({ item: toItem(updated, all) });
});

export const finishItem = close("done");
export const dropItem = close("dropped");

export const reopenItem = route("write", "seen", async (_request, params, caller, d, body) => {
  onlyFields(body, []);
  const [all, row] = await Promise.all([people(d), itemById(d, uuid(params.id, "item ID"))]);
  allow(caller, row, "owner");
  if (row.status === "open") return json({ item: toItem(row, all) });
  const updated = await change(d, row, { status: "open", evidence: null, closed_by_id: null, closed_at: null }, all);
  return json({ item: toItem(updated, all) });
});

// ---------- the board ----------

export const board = route("read", "seen", async (request, _params, caller, d) => {
  const query = new URL(request.url).searchParams;
  const tz = timeZone(query.get("tz"));
  const now = new Date();
  const [all, days] = await Promise.all([people(d), rpc(d, "house_local_day", { p_tz: tz, p_at: now.toISOString() })]);
  if (!days[0]) throw new HttpError(503, "Home Base could not read the board.");
  const only = query.get("project") ? findProject(all, query.get("project")) : null;
  const shown = only ? [only] : all.projects.filter((project) => project.status === "active");
  const read = (filter: Record<string, string>) => select(d, "today_items", new URLSearchParams({
    ...filter, select: COLUMNS, limit: "1000",
  }));
  const [open, closed] = await Promise.all([
    read({ status: "eq.open", order: "created_at.asc" }),
    read({ status: "in.(done,dropped)", closed_at: `gte.${new Date(days[0].day_start).toISOString()}`, order: "closed_at.desc" }),
  ]);
  const lana = all.agents.find((agent) => agent.slug === LANA);
  const visible = new Set(shown.map((project) => project.id));
  // Lana's lines ignore the project's status: archiving a project must not make one vanish unticked.
  const items = (rows: any[], owner: string) => rows
    .filter((row) => row.owner_id === owner && (visible.has(row.project_id) || (!only && owner === lana?.id))).map((row) => toItem(row, all, now.getTime()));
  const team = all.agents.filter((agent) => agent.slug !== LANA)
    .map((agent) => ({
      owner: { slug: agent.slug, handle: agent.handle, display_name: agent.display_name },
      open: items(open, agent.id), closed_today: items(closed, agent.id),
    }))
    .filter((entry) => entry.open.length || entry.closed_today.length);
  return json({
    generated_at: now.toISOString(), tz, me: caller.slug,
    projects: shown.map(({ slug: id, title: name }) => ({ slug: id, title: name })),
    owners: all.agents.filter((agent) => agent.active).map(({ slug: id, handle, display_name }) => ({ slug: id, handle, display_name })),
    lana: lana ? items(open, lana.id) : [],
    lana_closed_today: lana ? items(closed, lana.id) : [],
    team,
  });
});
