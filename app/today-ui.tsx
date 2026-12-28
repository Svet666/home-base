"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type { Identity } from "./projects-ui";

// The Today board: Lana's open lines pinned on top until she ticks them, then the team's.
// Types come from docs/today-board-contract.md, not from lib/today, so the UI builds on its own.

type Person = { slug: string; handle: string; display_name: string };
type Item = {
  id: string;
  project: { slug: string; title: string } | null;
  owner: Person | null;
  title: string;
  note: string | null;
  link: string | null;
  status: "open" | "done" | "dropped";
  evidence: string | null;
  age_days: number;
};
type Board = {
  me: string;
  projects: { slug: string; title: string }[];
  owners: Person[];
  lana: Item[];
  lana_closed_today: Item[];
  team: { owner: Person; open: Item[]; closed_today: Item[] }[];
};

class Unauthorized extends Error {}

async function api<T = any>(identity: Identity, path: string, method = "GET", body?: unknown): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${identity.token}`, "x-agent-id": identity.agentId };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(path, { method, cache: "no-store", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) throw new Unauthorized("That agent ID and token do not match.");
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data as T;
}

const LANA = "lana";
const UNDO_MS = 10_000;
const age = (days: number) => (days < 1 ? "today" : days === 1 ? "1 day" : `${days} days`);
const isUrl = (link: string) => /^https?:\/\//i.test(link);

function browserTz(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York"; } catch { return "America/New_York"; }
}

export function TodayBoard({ identity, onClose, onUnauthorized }: { identity: Identity; onClose: () => void; onUnauthorized: () => void }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState("");
  const [undo, setUndo] = useState<Item | null>(null);
  const [tz] = useState(browserTz);
  const latest = useRef(0);

  const fail = useCallback((caught: unknown) => {
    if (caught instanceof Unauthorized) return onUnauthorized();
    setError(caught instanceof Error ? caught.message : "Something went wrong.");
  }, [onUnauthorized]);

  const load = useCallback(async () => {
    // Only the newest read counts: a slow refresh must not bring back a line she just ticked.
    const turn = ++latest.current;
    try {
      const data = await api<Board>(identity, `/api/today?${new URLSearchParams({ tz })}`);
      if (turn !== latest.current) return;
      setBoard(data);
      setError("");
    } catch (caught) {
      if (turn === latest.current) fail(caught);
    }
  }, [identity, tz, fail]);

  useEffect(() => {
    load();
    const timer = window.setInterval(load, 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [undo]);

  /** Returns whether it worked, so a form keeps its text when it didn't. */
  const act = useCallback(async (key: string, path: string, method: string, body?: unknown) => {
    setBusy(key);
    try {
      await api(identity, path, method, body);
      await load();
      return true;
    } catch (caught) {
      fail(caught);
      return false;
    } finally {
      setBusy("");
    }
  }, [identity, load, fail]);

  const tick = async (item: Item) => {
    if (await act(item.id, `/api/today/items/${item.id}/done`, "POST", {})) setUndo(item);
  };
  const reopen = async (item: Item) => {
    if (await act(item.id, `/api/today/items/${item.id}/reopen`, "POST", {})) setUndo(null);
  };
  const drop = (item: Item, reason: string) => act(item.id, `/api/today/items/${item.id}/drop`, "POST", { reason });

  const canTick = board?.me === LANA;
    const every = board ? [...board.lana, ...board.lana_closed_today, ...board.team.flatMap((entry) => [...entry.open, ...entry.closed_today])] : [];
  // From the lines, not from board.projects: her line in an archived project still needs its group.
  const chips = [...new Map(every.flatMap((item) => (item.project ? [[item.project.slug, item.project] as const] : []))).values()]
    .sort((a, b) => a.title.localeCompare(b.title));
  // If the last line of the chosen project goes away, fall back to All instead of an empty board.
  const active = chips.some((project) => project.slug === filter) ? filter : "";
  const shown = (items: Item[]) => (active ? items.filter((item) => item.project?.slug === active) : items);
  const mine = shown(board?.lana ?? []);
  const mineDone = shown(board?.lana_closed_today ?? []);
  const groups = chips.map((project) => ({ project, items: mine.filter((item) => item.project?.slug === project.slug) })).filter((group) => group.items.length);
  const team = (board?.team ?? []).map((entry) => ({ ...entry, open: shown(entry.open), closed_today: shown(entry.closed_today) }))
    .filter((entry) => entry.open.length || entry.closed_today.length);

  return (
    <section className="projects today" aria-label="Today">
      <div className="projects-head">
        <strong>Today</strong>
        <span className="projects-actions">
          <button type="button" className="link" onClick={load}>refresh</button>
          <button type="button" className="link" onClick={onClose} aria-label="Close today">close</button>
        </span>
      </div>

      {error && <p className="projects-error" role="alert">{error}</p>}
      {board === null && !error && <p className="projects-empty">Loading…</p>}

      {board && (
        <>
          {chips.length > 1 && (
            <div className="today-filter" role="group" aria-label="Filter by project">
              <button type="button" aria-pressed={active === ""} onClick={() => setFilter("")}>All</button>
              {chips.map((project) => (
                <button key={project.slug} type="button" aria-pressed={active === project.slug} onClick={() => setFilter(project.slug)}>{project.title}</button>
              ))}
            </div>
          )}

          <h3>{canTick ? "Yours" : "Lana's"}</h3>
          {undo && (
            <p className="today-undo" role="status">
              Done: {undo.title} <button type="button" className="link" disabled={busy === undo.id} onClick={() => reopen(undo)}>undo</button>
            </p>
          )}
          {mine.length === 0 && <p className="projects-empty">Nothing waiting. 🤍</p>}
          {groups.map(({ project, items }) => (
            <div key={project.slug} className="today-group">
              <h4>{project.title}</h4>
              <ul>
                {items.map((item) => (
                  <OpenLine key={item.id} item={item} canTick={canTick} busy={busy === item.id} onTick={tick} onDrop={drop} />
                ))}
              </ul>
            </div>
          ))}
          <Closed items={mineDone} canReopen={canTick} busy={busy} onReopen={reopen} />

          {team.length > 0 && <h3>Team</h3>}
          <div className="house-grid">
            {team.map((entry) => (
              <div key={entry.owner.slug} className="house-card">
                <strong>{entry.owner.display_name}</strong>
                <ul>
                  {entry.open.map((item) => (
                    <li key={item.id}>
                      <span className="house-title">{item.title}</span>
                      <small><span className="chip">{item.project?.title}</span> {age(item.age_days)}</small>
                      {item.note && <details><summary>note</summary><p>{item.note}</p></details>}
                    </li>
                  ))}
                </ul>
                <Closed items={entry.closed_today} canReopen={canTick} busy={busy} onReopen={reopen} />
              </div>
            ))}
          </div>

          <AddLine board={board} project={active} busy={busy === "add"} onAdd={(body) => act("add", "/api/today/items", "POST", body)} />
        </>
      )}
    </section>
  );
}

function OpenLine({ item, canTick, busy, onTick, onDrop }: {
  item: Item; canTick: boolean; busy: boolean; onTick: (item: Item) => void; onDrop: (item: Item, reason: string) => Promise<boolean>;
}) {
  const [dropping, setDropping] = useState(false);
  const [reason, setReason] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (reason.trim()) await onDrop(item, reason.trim());
  };
  return (
    <li className="today-line">
      <label>
        <input type="checkbox" checked={busy} disabled={!canTick || busy} onChange={() => onTick(item)} />
        <span>{item.title}</span>
      </label>
      {item.note && <p>{item.note}</p>}
      <small>
        {age(item.age_days)}
        {item.link && <> · {isUrl(item.link) ? <a href={item.link} target="_blank" rel="noreferrer">open link</a> : item.link}</>}
        {canTick && <> · <button type="button" className="link" onClick={() => setDropping((open) => !open)} aria-expanded={dropping}>won&apos;t happen</button></>}
      </small>
      {dropping && (
        <form className="today-drop" onSubmit={submit}>
          <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} placeholder="Why? One line is enough." aria-label="Reason" autoFocus />
          <button type="submit" disabled={busy || !reason.trim()}>Drop it</button>
        </form>
      )}
    </li>
  );
}

function Closed({ items, canReopen, busy, onReopen }: { items: Item[]; canReopen: boolean; busy: string; onReopen: (item: Item) => void }) {
  if (!items.length) return null;
  return (
    <details className="today-closed">
      <summary>{items.length} closed today</summary>
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <s>{item.title}</s>
            <small>
              {item.status === "dropped" ? "dropped" : "done"}{item.evidence ? `: ${item.evidence}` : ""}
              {canReopen && <> · <button type="button" className="link" disabled={busy === item.id} onClick={() => onReopen(item)}>reopen</button></>}
            </small>
          </li>
        ))}
      </ul>
    </details>
  );
}

function AddLine({ board, project, busy, onAdd }: { board: Board; project: string; busy: boolean; onAdd: (body: Record<string, string>) => Promise<boolean> }) {
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [chosen, setChosen] = useState("");
  const [owner, setOwner] = useState(board.me);
  const slug = chosen || project || board.projects[0]?.slug || "";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await onAdd({ project: slug, owner, title: title.trim(), note: note.trim() })) { setTitle(""); setNote(""); }
  };
  if (!board.projects.length) return null;
  return (
    <details className="today-add">
      <summary>Add a line</summary>
      <form onSubmit={submit}>
        <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} placeholder="What needs doing?" aria-label="Title" required />
        <textarea value={note} onChange={(event) => setNote(event.target.value)} maxLength={2000} rows={2} placeholder="Note (optional)" aria-label="Note" />
        <select value={slug} onChange={(event) => setChosen(event.target.value)} aria-label="Project">
          {board.projects.map((item) => <option key={item.slug} value={item.slug}>{item.title}</option>)}
        </select>
        <select value={owner} onChange={(event) => setOwner(event.target.value)} aria-label="Whose">
          {board.owners.map((item) => <option key={item.slug} value={item.slug}>{item.slug === board.me ? "Mine" : item.display_name}</option>)}
        </select>
        <button type="submit" disabled={busy || !title.trim()}>Add</button>
      </form>
    </details>
  );
}
