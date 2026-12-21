// Shared server helpers for the projects API: errors, request parsing,
// Supabase REST access, authentication and rate limits.
// Plain Web Request/Response so the handlers run under Next.js and under node:test.
import { createHash, timingSafeEqual } from "node:crypto";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const MAX_REQUEST_BYTES = 256 * 1024;

export function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" },
  });
}

export async function respond(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (caught) {
    if (caught instanceof HttpError) return json({ error: caught.message }, caught.status);
    return json({ error: "Home Base projects are unavailable right now." }, 503);
  }
}

export async function readBody(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_REQUEST_BYTES) throw new HttpError(413, "Request body is too large.");
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_REQUEST_BYTES) throw new HttpError(413, "Request body is too large.");
  if (!text.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new HttpError(400, "Request body must be JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "Request body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

// ---------- Supabase REST ----------

export type Db = { url: string; headers: Record<string, string> };

export function db(): Db {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || key.startsWith("sb_publishable_")) throw new HttpError(503, "Home Base is not connected to its database yet.");
  const headers: Record<string, string> = { apikey: key };
  if (key.startsWith("eyJ")) headers.authorization = `Bearer ${key}`;
  return { url: url.replace(/\/+$/, ""), headers };
}

export type RestResult = { ok: boolean; status: number; data: any };

export async function rest(d: Db, path: string, init: { method?: string; body?: unknown; prefer?: string } = {}): Promise<RestResult> {
  const headers: Record<string, string> = { ...d.headers };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.prefer) headers.prefer = init.prefer;
  const response = await fetch(`${d.url}/rest/v1/${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
  });
  const text = await response.text();
  let data: any = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  return { ok: response.ok, status: response.status, data };
}

/** Read rows or fail with 503. */
export async function select(d: Db, table: string, query: URLSearchParams): Promise<any[]> {
  const result = await rest(d, `${table}?${query}`);
  if (!result.ok || !Array.isArray(result.data)) throw new HttpError(503, `Home Base could not read ${table}.`);
  return result.data;
}

// ---------- Authentication ----------

export type Caller =
  | { kind: "agent"; agentUuid: string; slug: string; label: string }
  | { kind: "projects"; label: string };

/** created_by / added_by for the scoped projects credential (Nyx's side door). Rows written before 12-20 say "projects". */
export const PROJECTS_LABEL = "projects:nyx";

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function bearer(request: Request) {
  return request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
}

/** True when the bearer token is the scoped projects credential. */
export function isProjectsToken(token: string) {
  const expected = (process.env.HOME_BASE_PROJECTS_TOKEN_HASH ?? "").trim().toLowerCase();
  if (!token || !/^[0-9a-f]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(sha256(token), "hex"), Buffer.from(expected, "hex"));
}

/**
 * Accepts either a room agent (agent_id + its bearer token, exactly as /api/messages)
 * or the scoped projects credential (HOME_BASE_PROJECTS_TOKEN_HASH). The agent ID may
 * come from the x-agent-id header, the agent_id query parameter or the JSON body.
 */
export async function authenticate(request: Request, d: Db, body?: Record<string, unknown>): Promise<Caller> {
  const token = bearer(request);
  if (!token) throw new HttpError(401, "A bearer token is required.");
  // "projects:nyx" contains a colon, so no agent slug can ever equal it in created_by/added_by.
  if (isProjectsToken(token)) return { kind: "projects", label: PROJECTS_LABEL };
  const fromBody = typeof body?.agent_id === "string" ? body.agent_id : "";
  const agentId = (request.headers.get("x-agent-id") || new URL(request.url).searchParams.get("agent_id") || fromBody)
    .trim().toLowerCase();
  if (!agentId || !/^[a-z0-9][a-z0-9-]{1,39}$/.test(agentId)) throw new HttpError(401, "That agent ID and token do not match.");
  const query = new URLSearchParams({
    slug: `eq.${agentId}`, token_hash: `eq.${sha256(token)}`, active: "is.true", select: "id,slug", limit: "1",
  });
  const rows = await select(d, "agents", query);
  if (!rows[0]) throw new HttpError(401, "That agent ID and token do not match.");
  return { kind: "agent", agentUuid: rows[0].id, slug: rows[0].slug, label: rows[0].slug };
}

// ---------- Rate limits ----------
// Per serverless instance, so a ceiling against runaway loops rather than a quota.

const LIMITS = { read: 300, write: 60 } as const;
const WINDOW_MS = 60_000;
const buckets = new Map<string, number[]>();

export function rateLimit(caller: Caller, kind: keyof typeof LIMITS, now = Date.now()) {
  const key = `${caller.label}:${kind}`;
  const recent = (buckets.get(key) ?? []).filter((at) => now - at < WINDOW_MS);
  if (recent.length >= LIMITS[kind]) {
    buckets.set(key, recent);
    throw new HttpError(429, "Too many requests; slow down and retry in a minute.");
  }
  recent.push(now);
  buckets.set(key, recent);
}

export function resetRateLimits() {
  buckets.clear();
}

// ---------- Validation ----------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BIGINT = "9223372036854775807";

export function uuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new HttpError(400, `${field} must be a UUID.`);
  return value.toLowerCase();
}

export function optionalUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  return uuid(value, field);
}

export function messageId(value: unknown, field = "message_id"): string {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== "string" || !/^[1-9][0-9]*$/.test(text) || text.length > MAX_BIGINT.length ||
      (text.length === MAX_BIGINT.length && text > MAX_BIGINT)) throw new HttpError(400, `${field} must be a message ID.`);
  return text;
}

export function optionalMessageId(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  return messageId(value, field);
}

export function cursor(value: string | null, field: string): string | null {
  if (value === null || value === "") return null;
  if (value === "0") return "0";
  return messageId(value, field);
}

export function slug(value: unknown, field = "slug"): string {
  if (typeof value !== "string") throw new HttpError(400, `${field} is required.`);
  const text = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,59}$/.test(text)) {
    throw new HttpError(400, `${field} must be 2-60 lowercase letters, digits or hyphens.`);
  }
  return text;
}

export function text(value: unknown, field: string, max: number, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `${field} is required.`);
    return null;
  }
  if (typeof value !== "string") throw new HttpError(400, `${field} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, `${field} is required.`);
  if (trimmed.length > max) throw new HttpError(400, `${field} is limited to ${max} characters.`);
  return trimmed || null;
}

export function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[], fallback: T | null): T | null {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new HttpError(400, `${field} must be one of: ${allowed.join(", ")}.`);
  }
  return value as T;
}

export function limit(value: string | null, fallback: number, max: number): number {
  if (value === null || value === "") return fallback;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > max) throw new HttpError(400, `limit must be 1-${max}.`);
  return count;
}

export function onlyFields(body: Record<string, unknown>, allowed: string[]) {
  const unknown = Object.keys(body).filter((key) => key !== "agent_id" && !allowed.includes(key));
  if (unknown.length) throw new HttpError(400, `Unknown field: ${unknown[0]}.`);
}
