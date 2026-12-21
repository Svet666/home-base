// Pure input checks for the house API (slice 3). No time zone math here: Postgres does that.
import { HttpError } from "@/lib/projects/core";

export const DEFAULT_TZ = "America/New_York";
export const STATUS_MAX = 140;
export const MAX_ACTIVE_EVENTS = 200;
export const DAY_MS = 86_400_000;

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/i;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{8,100}$/;

/** An instant from a query string; it must carry Z or an offset. */
export function instant(value: string | null, field: string): Date | null {
  if (value === null || value === "") return null;
  const parsed = Date.parse(value);
  if (!INSTANT.test(value) || Number.isNaN(parsed)) {
    throw new HttpError(400, `${field} must be an ISO instant with Z or an offset, e.g. 2026-12-27T20:00:00Z.`);
  }
  return new Date(parsed);
}

export function timeZone(value: unknown, field = "tz"): string {
  if (value === undefined || value === null || value === "") return DEFAULT_TZ;
  if (typeof value !== "string" || value.length > 64) throw new HttpError(400, `${field} must be an IANA time zone.`);
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
  } catch {
    throw new HttpError(400, `${field} must be an IANA time zone, e.g. America/New_York.`);
  }
  return value;
}

function realDate(y: string, m: string, d: string) {
  const at = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return at.getUTCFullYear() === Number(y) && at.getUTCMonth() === Number(m) - 1 && at.getUTCDate() === Number(d);
}

/** "YYYY-MM-DDTHH:MM" (timed) or "YYYY-MM-DD" (all-day) -> "YYYY-MM-DDTHH:MM:00" for the database. */
export function localStart(value: unknown, allDay: boolean): string {
  const match = typeof value === "string" ? value.trim().match(LOCAL) : null;
  if (!match || !realDate(match[1], match[2], match[3])) {
    throw new HttpError(400, "start must be a local wall clock: YYYY-MM-DDTHH:MM, or YYYY-MM-DD for all-day.");
  }
  const [, y, m, d, hh, mm] = match;
  if (allDay) {
    if (hh !== undefined) throw new HttpError(400, "An all-day event's start is a date: YYYY-MM-DD.");
    return `${y}-${m}-${d}T00:00:00`;
  }
  if (hh === undefined) throw new HttpError(400, "start needs a time (YYYY-MM-DDTHH:MM), or set all_day.");
  if (Number(hh) > 23 || Number(mm) > 59) throw new HttpError(400, "start has an invalid time.");
  return `${y}-${m}-${d}T${hh}:${mm}:00`;
}

export function date(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  const match = typeof value === "string" ? value.match(DATE) : null;
  if (!match || !realDate(match[1], match[2], match[3])) throw new HttpError(400, `${field} must be a date: YYYY-MM-DD.`);
  return value as string;
}

export function minutes(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${field} must be a whole number of minutes, ${min}-${max}.`);
  }
  return value;
}

export function bool(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new HttpError(400, `${field} must be true or false.`);
  return value;
}

export function requestId(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !REQUEST_ID.test(value)) {
    throw new HttpError(400, "client_request_id must be 8-100 characters of letters, digits, . _ : or -.");
  }
  return value;
}

/** The wall clock in a time zone at an instant: "YYYY-MM-DDTHH:MM:SS". Throws on an unknown zone. */
export function localNow(tz: string, at: Date): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(at).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/**
 * Can this (not cancelled) event still occur? The same rule as public.house_event_live (009):
 * a one-off whose start is still ahead, or a weekly whose repeat_until is null or not passed.
 * Only finished events are free; an unreadable time zone counts.
 */
export function canStillOccur(row: { start_local: string; tz?: string | null; recurrence?: string | null; repeat_until?: string | null }, at = new Date()): boolean {
  let now: string;
  try { now = localNow(row.tz || DEFAULT_TZ, at); } catch { return true; }
  if (row.recurrence === "weekly") return !row.repeat_until || String(row.repeat_until).slice(0, 10) >= now.slice(0, 10);
  return String(row.start_local).replace(" ", "T").slice(0, 19) > now;
}

/** Characters as Postgres counts them (code points). */
export const chars = (value: string) => [...value].length;

export function title(value: unknown): string {
  if (value === undefined || value === null) throw new HttpError(400, "title is required.");
  if (typeof value !== "string") throw new HttpError(400, "title must be text.");
  const result = value.trim();
  if (!result) throw new HttpError(400, "title is required.");
  if (chars(result) > 200) throw new HttpError(400, "title is limited to 200 characters.");
  return result;
}

export function note(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new HttpError(400, "note must be text.");
  const trimmed = value.trim();
  if (chars(trimmed) > 2000) throw new HttpError(400, "note is limited to 2000 characters.");
  return trimmed || null;
}

export function status(value: unknown): string | null {
  if (value === undefined) throw new HttpError(400, "now is required (empty text or null clears it).");
  if (value === null) return null;
  if (typeof value !== "string") throw new HttpError(400, "now must be text.");
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (chars(trimmed) > STATUS_MAX) throw new HttpError(400, `now is limited to ${STATUS_MAX} characters.`);
  return trimmed || null;
}

/** The stored definition of an event, as the database row wants it. */
export type EventFields = {
  title: string; note: string | null; start_local: string; tz: string; all_day: boolean;
  duration_minutes: number; recurrence: "none" | "weekly"; repeat_until: string | null;
  wake_offset_minutes: number | null;
};

export const EVENT_INPUT_FIELDS = [
  "title", "start", "tz", "all_day", "duration_minutes", "recurrence", "repeat_until", "wake_offset_minutes", "note",
];

/**
 * Validate a create body, or a patch merged over an existing event.
 * `base` is the current event (PATCH) or null (POST).
 */
export function eventFields(body: Record<string, unknown>, base: EventFields | null): EventFields {
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
  const allDay = has("all_day") ? bool(body.all_day, "all_day") : base?.all_day ?? false;
  let start: string;
  if (has("start")) start = localStart(body.start, allDay);
  else if (base) {
    if (allDay && !base.start_local.endsWith("T00:00:00")) {
      throw new HttpError(400, "An all-day event's start is a date: send start as YYYY-MM-DD.");
    }
    start = base.start_local;
  } else throw new HttpError(400, "start is required.");

  const recurrence = (has("recurrence")
    ? (body.recurrence === "none" || body.recurrence === "weekly" ? body.recurrence
      : (() => { throw new HttpError(400, "recurrence must be one of: none, weekly."); })())
    : base?.recurrence ?? "none") as "none" | "weekly";

  let duration: number;
  if (has("duration_minutes") && body.duration_minutes !== null) duration = minutes(body.duration_minutes, "duration_minutes", 1, 10080);
  else if (base && !(has("all_day") && allDay !== base.all_day)) duration = base.duration_minutes;
  else duration = allDay ? 1440 : 30;

  let repeatUntil = has("repeat_until") ? date(body.repeat_until, "repeat_until") : base?.repeat_until ?? null;
  if (recurrence === "none" && !has("repeat_until")) repeatUntil = null;

  const wake = has("wake_offset_minutes")
    ? (body.wake_offset_minutes === null ? null : minutes(body.wake_offset_minutes, "wake_offset_minutes", 0, 10080))
    : base?.wake_offset_minutes ?? null;

  const fields: EventFields = {
    title: has("title") || !base ? title(body.title) : base.title,
    note: has("note") ? note(body.note) : base?.note ?? null,
    start_local: start,
    tz: has("tz") || !base ? timeZone(body.tz) : base.tz,
    all_day: allDay,
    duration_minutes: duration,
    recurrence,
    repeat_until: repeatUntil,
    wake_offset_minutes: wake,
  };
  if (fields.all_day && fields.wake_offset_minutes !== null) {
    throw new HttpError(400, "All-day events cannot wake anyone; give it a time.");
  }
  if (fields.all_day && fields.duration_minutes % 1440 !== 0) {
    throw new HttpError(400, "An all-day event lasts whole days (duration_minutes a multiple of 1440).");
  }
  if (fields.repeat_until !== null && fields.recurrence !== "weekly") {
    throw new HttpError(400, "repeat_until needs recurrence weekly.");
  }
  if (fields.repeat_until !== null && fields.repeat_until < fields.start_local.slice(0, 10)) {
    throw new HttpError(400, "repeat_until cannot be before the start date.");
  }
  return fields;
}
