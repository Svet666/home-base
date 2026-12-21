// Projects API handlers (Home Base v2, slice 1).
//
// Two kinds of caller (see core.authenticate):
//   agent    - a room agent or Lana with agent_id + bearer token: full access.
//   projects - the scoped HOME_BASE_PROJECTS_TOKEN credential (meant for ChatGPT):
//              projects, tags, conversations and artifacts, but only room messages
//              that are already tagged to a project or mapped into a conversation.
//              It cannot use /api/messages at all (that route only accepts agents).
// Untag and unmap only remove join rows; room messages are never deleted here.
import {
  HttpError, authenticate, cursor, db, json, limit, messageId, oneOf, onlyFields, optionalMessageId,
  optionalUuid, rateLimit, readBody, respond, rest, select, sha256, slug, text, uuid,
  type Caller, type Db,
} from "@/lib/projects/core";

type Params = Record<string, string>;
type Handler = (request: Request, params: Params) => Promise<Response>;

export const PROJECT_STATUSES = ["active", "paused", "archived"] as const;
export const CONVERSATION_STATUSES = ["open", "closed", "archived"] as const;
export const TAG_TYPES = ["decision", "observation", "question", "action"] as const;
export const ARTIFACT_FORMATS = ["markdown", "text", "json"] as const;
export const ARTIFACT_MAX_CHARS = 100_000;
export const MAX_TAGS_PER_PROJECT = 500;
export const MAX_MESSAGES_PER_CONVERSATION = 500;
const MAX_IDS_PER_CALL = 100;
const PREVIEW_CHARS = 400;

const PROJECT_FIELDS = "id,slug,title,description,status,created_by,created_at,updated_at";
const CONVERSATION_FIELDS = "id,title,summary,status,parent_conversation_id,created_by,created_at,updated_at";
const MESSAGE_FIELDS = "id,delivery_order,body,created_at,reply_to,agent:agents(handle,display_name)";
const ARTIFACT_META = "id,project_id,conversation_id,source_message_id,title,kind,format,size_bytes,body_sha256,supersedes_id,request_id,created_by,created_at";

const inList = (values: string[]) => `in.(${values.join(",")})`;
const databaseMessageId = (value: string) => Number.isSafeInteger(Number(value)) ? Number(value) : value;

function route(kind: "read" | "write", run: (request: Request, params: Params, caller: Caller, d: Db, body: Record<string, unknown>) => Promise<Response>): Handler {
  return (request, params) => respond(async () => {
    const d = db();
    const body = kind === "write" ? await readBody(request) : {};
    const caller = await authenticate(request, d, body);
    rateLimit(caller, kind);
    return run(request, params, caller, d, body);
  });
}

// ---------- lookups ----------

async function projectBySlug(d: Db, value: unknown) {
  const key = slug(value, "project");
  const rows = await select(d, "projects", new URLSearchParams({ slug: `eq.${key}`, select: PROJECT_FIELDS, limit: "1" }));
  if (!rows[0]) throw new HttpError(404, "Project not found.");
  return rows[0];
}

async function conversationById(d: Db, value: unknown, field = "conversation_id") {
  const id = uuid(value, field);
  const rows = await select(d, "conversations", new URLSearchParams({ id: `eq.${id}`, select: CONVERSATION_FIELDS, limit: "1" }));
  if (!rows[0]) throw new HttpError(404, "Conversation not found.");
  return rows[0];
}

/** Message IDs (of those given) the projects credential may see: tagged or mapped. */
async function sharedIds(d: Db, ids: string[]): Promise<Set<string>> {
  const query = new URLSearchParams({ message_id: inList(ids), select: "message_id" });
  const [tags, maps] = await Promise.all([select(d, "message_projects", query), select(d, "conversation_messages", query)]);
  return new Set([...tags, ...maps].map((row) => String(row.message_id)));
}

/**
 * Every message ID must exist and be readable by the caller. For the projects
 * credential an unshared message is reported exactly like a missing one.
 */
async function requireMessages(d: Db, caller: Caller, ids: string[]) {
  const found = new Set((await select(d, "messages", new URLSearchParams({ id: inList(ids), select: "id" })))
    .map((row) => String(row.id)));
  const readable = caller.kind === "agent" ? found : new Set([...(await sharedIds(d, ids))].filter((id) => found.has(id)));
  const missing = ids.filter((id) => !readable.has(id));
  if (missing.length) {
    throw new HttpError(404, caller.kind === "agent"
      ? `Message not found: ${missing.join(", ")}.`
      : `Message not found or not shared with projects: ${missing.join(", ")}.`);
  }
}

function messageIds(body: Record<string, unknown>) {
  const raw = body.message_ids ?? (body.message_id === undefined ? undefined : [body.message_id]);
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_IDS_PER_CALL) {
    throw new HttpError(400, `message_ids must be a list of 1-${MAX_IDS_PER_CALL} message IDs.`);
  }
  return [...new Set(raw.map((value) => messageId(value)))];
}

function preview(message: any) {
  const body = String(message.body ?? "");
  const truncated = body.length > PREVIEW_CHARS;
  return { ...message, body: truncated ? body.slice(0, PREVIEW_CHARS) + "…" : body, truncated };
}

async function supersededBy(d: Db, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await select(d, "project_artifacts", new URLSearchParams({ supersedes_id: inList(ids), select: "id,supersedes_id" }));
  return new Map(rows.map((row) => [String(row.supersedes_id), String(row.id)]));
}

async function withSupersession(d: Db, rows: any[]) {
  const map = await supersededBy(d, rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, superseded_by: map.get(row.id) ?? null, latest: !map.has(row.id) }));
}

// ---------- projects ----------

export const listProjects = route("read", async (request, _params, _caller, d) => {
  const search = new URL(request.url).searchParams;
  const status = oneOf(search.get("status"), "status", PROJECT_STATUSES, null);
  const q = search.get("q");
  if (q !== null && q !== "" && !/^[A-Za-z0-9 _-]{1,60}$/.test(q)) throw new HttpError(400, "q may use letters, digits, spaces, _ and - (max 60).");
  const after = search.get("after");
  const count = limit(search.get("limit"), 50, 100);
  const query = new URLSearchParams({ select: "id,slug,title,description,status,updated_at", order: "slug.asc", limit: String(count + 1) });
  if (status) query.set("status", `eq.${status}`);
  if (q) query.set("or", `(slug.ilike.*${q.trim()}*,title.ilike.*${q.trim()}*)`);
  if (after) query.set("slug", `gt.${slug(after, "after")}`);
  const rows = await select(d, "projects", query);
  const page = rows.slice(0, count);
  return json({ projects: page, has_more: rows.length > count, next_cursor: page.length ? page[page.length - 1].slug : null });
});

export const createProject = route("write", async (_request, _params, caller, d, body) => {
  onlyFields(body, ["slug", "title", "description", "status"]);
  const row = {
    slug: slug(body.slug),
    title: text(body.title, "title", 200, true),
    description: text(body.description, "description", 4000, false),
    status: oneOf(body.status, "status", PROJECT_STATUSES, "active"),
    created_by: caller.label,
  };
  const result = await rest(d, "projects", { method: "POST", body: row, prefer: "return=representation" });
  if (result.status === 409) throw new HttpError(409, "A project with that slug already exists.");
  if (!result.ok) throw new HttpError(503, "The project could not be saved.");
  return json({ project: result.data[0], created: true }, 201);
});

export const updateProject = route("write", async (_request, params, _caller, d, body) => {
  onlyFields(body, ["title", "description", "status"]);
  const project = await projectBySlug(d, params.slug);
  const patch: Record<string, unknown> = {};
  if (body.title !== undefined) patch.title = text(body.title, "title", 200, true);
  if (body.description !== undefined) patch.description = text(body.description, "description", 4000, false);
  if (body.status !== undefined) patch.status = oneOf(body.status, "status", PROJECT_STATUSES, null);
  if (!Object.keys(patch).length) throw new HttpError(400, "Nothing to update.");
  const result = await rest(d, `projects?id=eq.${project.id}`, { method: "PATCH", body: patch, prefer: "return=representation" });
  if (!result.ok) throw new HttpError(503, "The project could not be updated.");
  return json({ project: result.data[0] });
});

/**
 * Compact table of contents for a project: metadata, its conversations, tagged
 * messages (previews, newest page first, paginated with messages_before) and the
 * latest artifact metadata. Expand a message with /api/project-messages/{id}.
 */
export const getProjectContext = route("read", async (request, params, _caller, d) => {
  const search = new URL(request.url).searchParams;
  const project = await projectBySlug(d, params.slug);
  const before = cursor(search.get("messages_before"), "messages_before");
  const count = limit(search.get("messages_limit"), 20, 50);
  const tagType = oneOf(search.get("tag_type"), "tag_type", TAG_TYPES, null);

  const tagQuery = new URLSearchParams({
    project_id: `eq.${project.id}`, select: "message_id,tag_type,added_by,created_at", limit: String(MAX_TAGS_PER_PROJECT),
  });
  if (tagType) tagQuery.set("tag_type", `eq.${tagType}`);
  const [tags, links, artifacts] = await Promise.all([
    select(d, "message_projects", tagQuery),
    select(d, "conversation_projects", new URLSearchParams({ project_id: `eq.${project.id}`, select: "conversation_id", limit: "200" })),
    select(d, "project_artifacts", new URLSearchParams({
      project_id: `eq.${project.id}`, select: ARTIFACT_META, order: "created_at.desc,id.desc", limit: "10",
    })),
  ]);

  let messages: any[] = [];
  let hasMoreMessages = false;
  if (tags.length) {
    const query = new URLSearchParams({
      id: inList(tags.map((tag) => String(tag.message_id))), select: MESSAGE_FIELDS,
      order: "delivery_order.desc", limit: String(count + 1),
    });
    if (before !== null) query.set("delivery_order", `lt.${before}`);
    const rows = await select(d, "messages", query);
    hasMoreMessages = rows.length > count;
    const byId = new Map(tags.map((tag) => [String(tag.message_id), tag]));
    messages = rows.slice(0, count).reverse().map((row) => {
      const tag = byId.get(String(row.id));
      return { ...preview(row), tag_type: tag?.tag_type ?? null, tagged_by: tag?.added_by ?? null };
    });
  }

  let conversations: any[] = [];
  if (links.length) {
    conversations = await select(d, "conversations", new URLSearchParams({
      id: inList(links.map((link) => String(link.conversation_id))),
      select: "id,title,summary,status,updated_at", order: "updated_at.desc", limit: "50",
    }));
  }

  return json({
    project,
    conversations,
    conversations_total: links.length,
    messages,
    messages_has_more: hasMoreMessages,
    messages_older_cursor: messages.length ? String(messages[0].delivery_order) : before,
    tagged_total: tags.length,
    artifacts: await withSupersession(d, artifacts),
  });
});

// ---------- tags ----------

export const tagMessage = route("write", async (_request, _params, caller, d, body) => {
  onlyFields(body, ["project", "message_id", "tag_type"]);
  const project = await projectBySlug(d, body.project);
  const id = messageId(body.message_id);
  const tagType = oneOf(body.tag_type, "tag_type", TAG_TYPES, null);
  await requireMessages(d, caller, [id]);
  const key = `project_id=eq.${project.id}&message_id=eq.${id}`;
  const existing = (await select(d, "message_projects", new URLSearchParams({ project_id: `eq.${project.id}`, message_id: `eq.${id}`, select: "*" })))[0];
  if (existing) {
    if (tagType && tagType !== existing.tag_type) {
      const result = await rest(d, `message_projects?${key}`, { method: "PATCH", body: { tag_type: tagType }, prefer: "return=representation" });
      if (!result.ok) throw new HttpError(503, "The tag could not be updated.");
      return json({ tag: result.data[0], created: false });
    }
    return json({ tag: existing, created: false });
  }
  const count = (await select(d, "message_projects", new URLSearchParams({ project_id: `eq.${project.id}`, select: "message_id", limit: String(MAX_TAGS_PER_PROJECT) }))).length;
  if (count >= MAX_TAGS_PER_PROJECT) throw new HttpError(409, `A project holds at most ${MAX_TAGS_PER_PROJECT} tagged messages.`);
  const row = { project_id: project.id, message_id: Number(id) <= Number.MAX_SAFE_INTEGER ? Number(id) : id, tag_type: tagType, added_by: caller.label };
  const result = await rest(d, "message_projects", { method: "POST", body: row, prefer: "return=representation" });
  if (result.status === 409) return json({ tag: row, created: false });
  if (!result.ok) throw new HttpError(503, "The tag could not be saved.");
  return json({ tag: result.data[0], created: true }, 201);
});

/** Removes the tag only. The room message itself is untouched. */
export const untagMessage = route("write", async (_request, _params, caller, d, body) => {
  onlyFields(body, ["project", "message_id"]);
  const project = await projectBySlug(d, body.project);
  const id = messageId(body.message_id);
  if (caller.kind === "projects") await requireMessages(d, caller, [id]);
  const result = await rest(d, `message_projects?project_id=eq.${project.id}&message_id=eq.${id}`, {
    method: "DELETE", prefer: "return=representation",
  });
  if (!result.ok) throw new HttpError(503, "The tag could not be removed.");
  return json({ removed: Array.isArray(result.data) && result.data.length > 0, message_deleted: false });
});

/** One message with its tags and conversations. The projects credential sees only shared messages. */
export const getMessage = route("read", async (_request, params, caller, d) => {
  const id = messageId(params.id, "message ID");
  await requireMessages(d, caller, [id]);
  const [rows, tags, maps] = await Promise.all([
    select(d, "messages", new URLSearchParams({ id: `eq.${id}`, select: MESSAGE_FIELDS, limit: "1" })),
    select(d, "message_projects", new URLSearchParams({ message_id: `eq.${id}`, select: "project_id,tag_type,added_by,created_at" })),
    select(d, "conversation_messages", new URLSearchParams({ message_id: `eq.${id}`, select: "conversation_id,position,added_by,created_at" })),
  ]);
  if (!rows[0]) throw new HttpError(404, "Message not found.");
  let projects: any[] = [];
  if (tags.length) {
    const found = await select(d, "projects", new URLSearchParams({ id: inList(tags.map((tag) => tag.project_id)), select: "id,slug,title" }));
    const bySlug = new Map(found.map((project) => [project.id, project]));
    projects = tags.map((tag) => ({ ...bySlug.get(tag.project_id), tag_type: tag.tag_type, tagged_by: tag.added_by }));
  }
  return json({ message: rows[0], projects, conversations: maps });
});

// ---------- conversations ----------

export const listConversations = route("read", async (request, _params, _caller, d) => {
  const search = new URL(request.url).searchParams;
  const count = limit(search.get("limit"), 50, 100);
  const status = oneOf(search.get("status"), "status", CONVERSATION_STATUSES, null);
  const query = new URLSearchParams({ select: CONVERSATION_FIELDS, order: "updated_at.desc,id.desc", limit: String(count) });
  if (status) query.set("status", `eq.${status}`);
  const projectParam = search.get("project");
  if (projectParam) {
    const project = await projectBySlug(d, projectParam);
    const links = await select(d, "conversation_projects", new URLSearchParams({ project_id: `eq.${project.id}`, select: "conversation_id", limit: "200" }));
    if (!links.length) return json({ conversations: [] });
    query.set("id", inList(links.map((link) => String(link.conversation_id))));
  }
  return json({ conversations: await select(d, "conversations", query) });
});

export const createConversation = route("write", async (_request, _params, caller, d, body) => {
  onlyFields(body, ["title", "summary", "status", "parent_conversation_id", "projects"]);
  const projectSlugs = body.projects === undefined ? [] : body.projects;
  if (!Array.isArray(projectSlugs) || projectSlugs.length > 10) throw new HttpError(400, "projects must be a list of up to 10 project slugs.");
  const projects = [];
  for (const value of new Set(projectSlugs.map((value) => slug(value, "project")))) projects.push(await projectBySlug(d, value));
  const parent = optionalUuid(body.parent_conversation_id, "parent_conversation_id");
  if (parent) await conversationById(d, parent, "parent_conversation_id");
  const row = {
    title: text(body.title, "title", 200, true),
    summary: text(body.summary, "summary", 4000, false),
    status: oneOf(body.status, "status", CONVERSATION_STATUSES, "open"),
    parent_conversation_id: parent,
    created_by: caller.label,
  };
  const result = await rest(d, "conversations", { method: "POST", body: row, prefer: "return=representation" });
  if (!result.ok) throw new HttpError(503, "The conversation could not be saved.");
  const conversation = result.data[0];
  if (projects.length) {
    const linked = await rest(d, "conversation_projects", {
      method: "POST", prefer: "return=minimal",
      body: projects.map((project) => ({ conversation_id: conversation.id, project_id: project.id, added_by: caller.label })),
    });
    if (!linked.ok) throw new HttpError(503, `Conversation ${conversation.id} was saved but its projects could not be linked.`);
  }
  return json({ conversation, projects: projects.map((project) => project.slug), created: true }, 201);
});

export const updateConversation = route("write", async (_request, params, _caller, d, body) => {
  onlyFields(body, ["title", "summary", "status"]);
  const conversation = await conversationById(d, params.id, "conversation ID");
  const patch: Record<string, unknown> = {};
  if (body.title !== undefined) patch.title = text(body.title, "title", 200, true);
  if (body.summary !== undefined) patch.summary = text(body.summary, "summary", 4000, false);
  if (body.status !== undefined) patch.status = oneOf(body.status, "status", CONVERSATION_STATUSES, null);
  if (!Object.keys(patch).length) throw new HttpError(400, "Nothing to update.");
  const result = await rest(d, `conversations?id=eq.${conversation.id}`, { method: "PATCH", body: patch, prefer: "return=representation" });
  if (!result.ok) throw new HttpError(503, "The conversation could not be updated.");
  return json({ conversation: result.data[0] });
});

/** Mapped messages in delivery order, full bodies, paginated with after (a delivery_order cursor). */
export const readConversation = route("read", async (request, params, _caller, d) => {
  const search = new URL(request.url).searchParams;
  const conversation = await conversationById(d, params.id, "conversation ID");
  const after = cursor(search.get("after"), "after");
  const count = limit(search.get("limit"), 50, 100);
  const [members, links] = await Promise.all([
    select(d, "conversation_messages", new URLSearchParams({
      conversation_id: `eq.${conversation.id}`, select: "message_id,position,added_by", limit: String(MAX_MESSAGES_PER_CONVERSATION),
    })),
    select(d, "conversation_projects", new URLSearchParams({ conversation_id: `eq.${conversation.id}`, select: "project_id" })),
  ]);
  let projects: any[] = [];
  if (links.length) {
    projects = await select(d, "projects", new URLSearchParams({ id: inList(links.map((link) => link.project_id)), select: "id,slug,title,status" }));
  }
  let messages: any[] = [];
  let hasMore = false;
  if (members.length) {
    const query = new URLSearchParams({
      id: inList(members.map((member) => String(member.message_id))), select: MESSAGE_FIELDS,
      order: "delivery_order.asc", limit: String(count + 1),
    });
    if (after !== null) query.set("delivery_order", `gt.${after}`);
    const rows = await select(d, "messages", query);
    hasMore = rows.length > count;
    const byId = new Map(members.map((member) => [String(member.message_id), member]));
    messages = rows.slice(0, count).map((row) => ({ ...row, position: byId.get(String(row.id))?.position ?? null }));
  }
  return json({
    conversation, projects, messages, has_more: hasMore, message_total: members.length,
    next_cursor: messages.length ? String(messages[messages.length - 1].delivery_order) : after,
  });
});

export const mapMessages = route("write", async (_request, params, caller, d, body) => {
  onlyFields(body, ["message_ids", "message_id", "position"]);
  const conversation = await conversationById(d, params.id, "conversation ID");
  const ids = messageIds(body);
  let position: number | null = null;
  if (body.position !== undefined && body.position !== null) {
    if (ids.length !== 1) throw new HttpError(400, "position can be set when mapping one message.");
    if (!Number.isInteger(body.position) || (body.position as number) < 0) throw new HttpError(400, "position must be a whole number, 0 or more.");
    position = body.position as number;
  }
  await requireMessages(d, caller, ids);
  const members = await select(d, "conversation_messages", new URLSearchParams({
    conversation_id: `eq.${conversation.id}`, select: "message_id", limit: String(MAX_MESSAGES_PER_CONVERSATION),
  }));
  const present = new Set(members.map((member) => String(member.message_id)));
  const added = ids.filter((id) => !present.has(id));
  if (members.length + added.length > MAX_MESSAGES_PER_CONVERSATION) {
    throw new HttpError(409, `A conversation holds at most ${MAX_MESSAGES_PER_CONVERSATION} messages.`);
  }
  if (added.length) {
    const result = await rest(d, "conversation_messages?on_conflict=conversation_id,message_id", {
      method: "POST", prefer: "resolution=ignore-duplicates,return=minimal",
      body: added.map((id) => ({ conversation_id: conversation.id, message_id: databaseMessageId(id), position, added_by: caller.label })),
    });
    if (result.status === 409) {
      // PT409 is the database capacity trigger (another writer filled it first); 23505 is the position index.
      if (result.data?.code === "PT409") throw new HttpError(409, `A conversation holds at most ${MAX_MESSAGES_PER_CONVERSATION} messages.`);
      throw new HttpError(409, "That position is already used in this conversation.");
    }
    if (!result.ok) throw new HttpError(503, "The messages could not be mapped.");
  }
  return json({ conversation_id: conversation.id, added, already_mapped: ids.filter((id) => present.has(id)) });
});

/** Removes mappings only. The room messages are untouched. */
export const unmapMessages = route("write", async (_request, params, caller, d, body) => {
  onlyFields(body, ["message_ids", "message_id"]);
  const conversation = await conversationById(d, params.id, "conversation ID");
  const ids = messageIds(body);
  if (caller.kind === "projects") await requireMessages(d, caller, ids);
  const result = await rest(d, `conversation_messages?conversation_id=eq.${conversation.id}&message_id=${inList(ids)}`, {
    method: "DELETE", prefer: "return=representation",
  });
  if (!result.ok) throw new HttpError(503, "The messages could not be unmapped.");
  const removed = Array.isArray(result.data) ? result.data.map((row: any) => String(row.message_id)) : [];
  return json({ conversation_id: conversation.id, removed, message_deleted: false });
});

export const linkConversationProject = route("write", async (_request, params, caller, d, body) => {
  onlyFields(body, ["project"]);
  const conversation = await conversationById(d, params.id, "conversation ID");
  const project = await projectBySlug(d, body.project);
  const result = await rest(d, "conversation_projects", {
    method: "POST", prefer: "return=minimal",
    body: { conversation_id: conversation.id, project_id: project.id, added_by: caller.label },
  });
  if (result.status === 409) return json({ linked: true, created: false });
  if (!result.ok) throw new HttpError(503, "The conversation could not be linked.");
  return json({ linked: true, created: true }, 201);
});

export const unlinkConversationProject = route("write", async (_request, params, _caller, d, body) => {
  onlyFields(body, ["project"]);
  const conversation = await conversationById(d, params.id, "conversation ID");
  const project = await projectBySlug(d, body.project);
  const result = await rest(d, `conversation_projects?conversation_id=eq.${conversation.id}&project_id=eq.${project.id}`, {
    method: "DELETE", prefer: "return=representation",
  });
  if (!result.ok) throw new HttpError(503, "The conversation could not be unlinked.");
  return json({ removed: Array.isArray(result.data) && result.data.length > 0 });
});

// ---------- connector replies ----------

/**
 * Database transaction owns identity, visibility, quota, idempotency and mapping.
 * PT409: a reused request_id with a different payload, or Nyx's own target conversation is full
 * (other conversations are never her concern: a full one is simply skipped by inheritance).
 */
export const reply = route("write", async (_request, params, caller, d, body) => {
  if (caller.kind !== "projects") throw new HttpError(403, "This route requires the projects credential.");
  // Unlike legacy project writes, this route also rejects agent_id explicitly.
  const unknown = Object.keys(body).find((key) => !["reply_to", "body", "request_id"].includes(key));
  if (unknown) throw new HttpError(400, `Unknown field: ${unknown}.`);
  const id = uuid(params.id, "conversation ID");
  const parent = messageId(body.reply_to, "reply_to");
  if (typeof body.body !== "string" || !body.body.trim() || body.body.length > 2000 || body.body.includes("\0")) {
    throw new HttpError(400, "body must be nonblank text of at most 2,000 characters.");
  }
  if (typeof body.request_id !== "string" || !/^[A-Za-z0-9._:-]{8,100}$/.test(body.request_id)) {
    throw new HttpError(400, "request_id must be 8-100 characters of letters, digits, . _ : or -.");
  }
  const result = await rest(d, "rpc/projects_reply", { method: "POST", body: {
    p_conversation_id: id, p_reply_to: parent, p_body: body.body, p_request_id: body.request_id,
  } });
  if (!result.ok) {
    const messages: Record<string, [number, string]> = {
      PT400: [400, "Invalid reply request."],
      PT404: [404, "Message not found in this conversation."],
      PT409: [409, "Reply conflicts with an existing request, or this conversation is full (500 messages)."],
      PT429: [429, "Nyx has reached her reply allowance."],
      PT503: [503, "Nyx is unavailable."],
    };
    const [status, message] = messages[result.data?.code] ?? [503, "Home Base could not save the reply."];
    const response = json({ error: message }, status);
    if (status === 429) {
      let seconds = 60;
      try { seconds = JSON.parse(result.data.details).retry_after; } catch { /* default */ }
      response.headers.set("retry-after", String(Number.isInteger(seconds) && seconds > 0 ? seconds : 60));
    }
    return response;
  }
  return json(result.data, result.data.created ? 201 : 200);
});

// ---------- artifacts ----------

/** Metadata only, newest first. latest_only=true drops superseded versions (a page may then be short). */
export const listArtifacts = route("read", async (request, params, _caller, d) => {
  const search = new URL(request.url).searchParams;
  const project = await projectBySlug(d, params.slug);
  const count = limit(search.get("limit"), 50, 100);
  const offsetText = search.get("offset") ?? "0";
  const offset = Number(offsetText);
  if (!Number.isInteger(offset) || offset < 0 || offset > 10_000) throw new HttpError(400, "offset must be 0-10000.");
  const query = new URLSearchParams({
    project_id: `eq.${project.id}`, select: ARTIFACT_META, order: "created_at.desc,id.desc",
    limit: String(count + 1), offset: String(offset),
  });
  const kind = search.get("kind");
  if (kind) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(kind)) throw new HttpError(400, "kind must be lowercase letters, digits or hyphens.");
    query.set("kind", `eq.${kind}`);
  }
  const rows = await select(d, "project_artifacts", query);
  let artifacts = await withSupersession(d, rows.slice(0, count));
  if (search.get("latest_only") === "true") artifacts = artifacts.filter((artifact) => artifact.latest);
  return json({ project: project.slug, artifacts, has_more: rows.length > count, next_offset: rows.length > count ? offset + count : null });
});

export const getArtifact = route("read", async (_request, params, _caller, d) => {
  const id = uuid(params.id, "artifact ID");
  const rows = await select(d, "project_artifacts", new URLSearchParams({ id: `eq.${id}`, select: `${ARTIFACT_META},body`, limit: "1" }));
  if (!rows[0]) throw new HttpError(404, "Artifact not found.");
  const [artifact] = await withSupersession(d, rows);
  const project = (await select(d, "projects", new URLSearchParams({ id: `eq.${artifact.project_id}`, select: "slug", limit: "1" })))[0];
  return json({ artifact: { ...artifact, project: project?.slug ?? null } });
});

function artifactReceipt(row: any, created: boolean, status = 200) {
  const { body: _body, request_hash: _hash, ...meta } = row;
  return json({ artifact: meta, created }, status);
}

/**
 * Save a text artifact. request_id makes retries safe: the same request_id with the
 * same payload returns the original receipt (created: false); with a different
 * payload it is rejected with 409. supersedes_id records a correction of an
 * artifact in the same project; each artifact can be superseded once.
 */
export const saveArtifact = route("write", async (_request, params, caller, d, body) => {
  onlyFields(body, ["title", "kind", "format", "body", "request_id", "source_message_id", "conversation_id", "supersedes_id"]);
  const projectSlug = slug(params.slug, "project");
  const requestId = body.request_id;
  if (typeof requestId !== "string" || !/^[A-Za-z0-9._:-]{8,100}$/.test(requestId)) {
    throw new HttpError(400, "request_id must be 8-100 characters of letters, digits, . _ : or -.");
  }
  const title = text(body.title, "title", 200, true);
  const kind = body.kind === undefined || body.kind === null ? "note" : body.kind;
  if (typeof kind !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(kind)) throw new HttpError(400, "kind must be lowercase letters, digits or hyphens (max 40).");
  const format = oneOf(body.format, "format", ARTIFACT_FORMATS, null);
  if (!format) throw new HttpError(400, "format is required: markdown, text or json.");
  const content = body.body;
  if (typeof content !== "string" || !content.trim()) throw new HttpError(400, "body is required text.");
  if (content.length > ARTIFACT_MAX_CHARS) throw new HttpError(413, `body is limited to ${ARTIFACT_MAX_CHARS} characters.`);
  if (format === "json") {
    try { JSON.parse(content); } catch { throw new HttpError(400, "body is not valid JSON."); }
  }
  const source = optionalMessageId(body.source_message_id, "source_message_id");
  const conversationId = optionalUuid(body.conversation_id, "conversation_id");
  const supersedes = optionalUuid(body.supersedes_id, "supersedes_id");
  // The hash keeps the pre-12-20 "projects" label so a retry across the label change still replays.
  const requestHash = sha256(JSON.stringify([caller.kind === "projects" ? "projects" : caller.label, projectSlug, title, kind, format, content, source, conversationId, supersedes]));

  const lookup = async () => (await select(d, "project_artifacts", new URLSearchParams({
    request_id: `eq.${requestId}`, select: `${ARTIFACT_META},request_hash`, limit: "1",
  })))[0];
  const replay = (row: any) => {
    if (row.request_hash !== requestHash) throw new HttpError(409, "request_id was already used for a different artifact.");
    return artifactReceipt(row, false);
  };
  const previous = await lookup();
  if (previous) return replay(previous);

  const project = await projectBySlug(d, projectSlug);
  if (conversationId) await conversationById(d, conversationId);
  if (source) await requireMessages(d, caller, [source]);
  if (supersedes) {
    const older = (await select(d, "project_artifacts", new URLSearchParams({ id: `eq.${supersedes}`, select: "id,project_id", limit: "1" })))[0];
    if (!older || older.project_id !== project.id) throw new HttpError(400, "supersedes_id must be an artifact in the same project.");
    const newer = (await supersededBy(d, [supersedes])).get(supersedes);
    if (newer) throw new HttpError(409, `That artifact was already superseded by ${newer}; supersede the newest version.`);
  }

  const row = {
    project_id: project.id, conversation_id: conversationId, source_message_id: source === null ? null : databaseMessageId(source),
    title, kind, format, body: content, body_sha256: sha256(content), size_bytes: Buffer.byteLength(content, "utf8"),
    supersedes_id: supersedes, request_id: requestId, request_hash: requestHash, created_by: caller.label,
  };
  const result = await rest(d, "project_artifacts", { method: "POST", body: row, prefer: "return=representation" });
  if (result.ok) return artifactReceipt(result.data[0], true, 201);
  if (result.status !== 409) throw new HttpError(503, "The artifact could not be saved.");
  const raced = await lookup();
  if (raced) return replay(raced);
  throw new HttpError(409, "That artifact was already superseded; supersede the newest version.");
});
