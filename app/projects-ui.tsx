"use client";

import { FormEvent, createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

// Room UI for projects: an optional panel plus a per-message tag picker.
// Both talk to the /api/projects* routes with the room identity (bearer + x-agent-id).

export type Identity = { agentId: string; token: string };

type Project = { id?: string; slug: string; title: string; description?: string | null; status: string; updated_at?: string };
type Preview = {
  id: string | number;
  delivery_order: string | number;
  body: string;
  created_at: string;
  truncated?: boolean;
  tag_type: string | null;
  agent?: { handle: string; display_name: string } | null;
};
type Conversation = { id: string; title: string; summary: string | null; status: string; updated_at: string };
type ArtifactMeta = {
  id: string;
  title: string;
  kind: string | null;
  format: string;
  size_bytes: number;
  created_at: string;
  created_by: string;
  latest: boolean;
  superseded_by: string | null;
};
type Context = {
  project: Project;
  conversations: Conversation[];
  conversations_total: number;
  messages: Preview[];
  messages_has_more: boolean;
  messages_older_cursor: string | null;
  tagged_total: number;
  artifacts: ArtifactMeta[];
};

const TAG_TYPES = ["decision", "observation", "question", "action"] as const;

async function api<T = any>(identity: Identity, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${identity.token}`,
    "x-agent-id": identity.agentId,
  };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(path, {
    method: init.method ?? "GET",
    cache: "no-store",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) throw new Unauthorized("That agent ID and token do not match.");
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data as T;
}

class Unauthorized extends Error {}

const errorText = (caught: unknown, fallback: string) => (caught instanceof Error ? caught.message : fallback);

// A 401 anywhere in the panel or the tag picker takes the room's lock path (like House).
const LockContext = createContext<() => void>(() => {});

function useReport() {
  const lockOut = useContext(LockContext);
  return useCallback((caught: unknown, fallback: string, show: (text: string) => void) => {
    if (caught instanceof Unauthorized) lockOut();
    else show(errorText(caught, fallback));
  }, [lockOut]);
}

// Same rule as the server (lib/projects/core.ts slug): 2-60 lowercase letters, digits or hyphens.
const SLUG_PATTERN = "[a-z0-9][a-z0-9\\-]{1,59}";
const REFRESH_MS = 60_000;
const when = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

// ---------- panel ----------

export function ProjectsPanel({ identity, refreshKey, onClose, onUnauthorized }: {
  identity: Identity;
  refreshKey: number;
  onClose: () => void;
  onUnauthorized: () => void;
}) {
  return (
    <LockContext.Provider value={onUnauthorized}>
      <ProjectsBody identity={identity} refreshKey={refreshKey} onClose={onClose} />
    </LockContext.Provider>
  );
}

function ProjectsBody({ identity, refreshKey, onClose }: { identity: Identity; refreshKey: number; onClose: () => void }) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [manual, setManual] = useState(0);
  const report = useReport();

  const loadList = useCallback(async () => {
    try {
      const data = await api<{ projects: Project[] }>(identity, "/api/projects?limit=100");
      setProjects(data.projects);
      setError("");
    } catch (caught) {
      report(caught, "Could not load projects.", setError);
    }
  }, [identity, report]);

  useEffect(() => { loadList(); }, [loadList, refreshKey]);

  const refresh = () => {
    setManual((count) => count + 1);
    if (!open) loadList();
  };

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const slug = String(form.get("slug") ?? "").trim().toLowerCase();
    const title = String(form.get("title") ?? "").trim();
    if (!slug || !title) return;
    try {
      await api(identity, "/api/projects", { method: "POST", body: { slug, title } });
      formElement.reset();
      setCreating(false);
      await loadList();
      setOpen(slug);
    } catch (caught) {
      report(caught, "Could not create the project.", setError);
    }
  }

  return (
    <section className="projects" aria-label="Projects">
      <div className="projects-head">
        {open ? (
          <button type="button" className="link" onClick={() => setOpen(null)}>← All projects</button>
        ) : (
          <strong>Projects</strong>
        )}
        <span className="projects-actions">
          {!open && <button type="button" className="link" onClick={() => setCreating((value) => !value)}>{creating ? "cancel" : "+ new"}</button>}
          <button type="button" className="link" onClick={refresh}>refresh</button>
          <button type="button" className="link" onClick={onClose} aria-label="Close projects">close</button>
        </span>
      </div>

      {error && <p className="projects-error" role="alert">{error}</p>}

      {!open && creating && (
        <form className="projects-new" onSubmit={create}>
          <input name="slug" placeholder="slug" required minLength={2} maxLength={60} pattern={SLUG_PATTERN} title="2-60 lowercase letters, digits or hyphens; starts with a letter or digit" aria-label="Project slug" />
          <input name="title" placeholder="Title" required maxLength={200} aria-label="Project title" />
          <button className="small">Create</button>
        </form>
      )}

      {!open && projects === null && !error && <p className="projects-empty">Loading…</p>}
      {!open && projects?.length === 0 && <p className="projects-empty">No projects yet.</p>}
      {!open && projects && projects.length > 0 && (
        <ul className="project-list">
          {projects.map((project) => (
            <li key={project.slug}>
              <button type="button" onClick={() => setOpen(project.slug)}>
                <span>{project.title}</span>
                <small>{project.slug}{project.status !== "active" && ` · ${project.status}`}</small>
              </button>
            </li>
          ))}
        </ul>
      )}

      {open && <ProjectView identity={identity} slug={open} refreshKey={`${refreshKey}:${manual}`} />}
    </section>
  );
}

function ProjectView({ identity, slug, refreshKey }: { identity: Identity; slug: string; refreshKey: string }) {
  const [context, setContext] = useState<Context | null>(null);
  const [older, setOlder] = useState<Preview[]>([]);
  const [cursor, setCursor] = useState<{ value: string | null; more: boolean }>({ value: null, more: false });
  const [error, setError] = useState("");
  const olderRef = useRef<Preview[]>([]);
  olderRef.current = older;
  const report = useReport();

  // keepOlder: a background refresh updates the newest page and keeps pages already loaded with "load older".
  const load = useCallback(async (keepOlder = false) => {
    try {
      const data = await api<Context>(identity, `/api/projects/${encodeURIComponent(slug)}?messages_limit=20`);
      setContext(data);
      if (keepOlder && olderRef.current.length > 0) {
        // The "load older" cursor stays where the older pages end.
        const fresh = new Set(data.messages.map((message) => String(message.id)));
        setOlder(olderRef.current.filter((message) => !fresh.has(String(message.id))));
      } else {
        setOlder([]);
        setCursor({ value: data.messages_older_cursor, more: data.messages_has_more });
      }
      setError("");
    } catch (caught) {
      report(caught, "Could not open the project.", setError);
    }
  }, [identity, slug, report]);

  useEffect(() => { load(); }, [load, refreshKey]);

  // While a project is open it reloads every minute, so new tags, conversations and artifacts show up.
  useEffect(() => {
    const timer = window.setInterval(() => load(true), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  async function loadOlder() {
    if (!cursor.value) return;
    try {
      const query = new URLSearchParams({ messages_limit: "20", messages_before: cursor.value });
      const data = await api<Context>(identity, `/api/projects/${encodeURIComponent(slug)}?${query}`);
      setOlder((current) => [...data.messages, ...current]);
      setCursor({ value: data.messages_older_cursor, more: data.messages_has_more });
    } catch (caught) {
      report(caught, "Could not load older messages.", setError);
    }
  }

  async function untag(messageId: string | number) {
    try {
      await api(identity, "/api/tags", { method: "DELETE", body: { project: slug, message_id: String(messageId) } });
      olderRef.current = olderRef.current.filter((message) => String(message.id) !== String(messageId));
      setOlder(olderRef.current);
      await load(true);
    } catch (caught) {
      report(caught, "Could not remove the tag.", setError);
    }
  }

  if (error && !context) return <p className="projects-error" role="alert">{error}</p>;
  if (!context) return <p className="projects-empty">Opening…</p>;
  const { project } = context;
  const messages = [...older, ...context.messages];

  return (
    <div className="project-view">
      <div className="project-title">
        <h2>{project.title}</h2>
        <small>{project.slug} · {project.status}</small>
      </div>
      {project.description && <p className="project-description">{project.description}</p>}
      {error && <p className="projects-error" role="alert">{error}</p>}

      <h3>Tagged messages <small>{context.tagged_total}</small></h3>
      {messages.length === 0 && <p className="projects-empty">Nothing tagged yet. Use “tag” on a room message.</p>}
      {cursor.more && <button type="button" className="link" onClick={loadOlder}>load older</button>}
      <ul className="project-items">
        {messages.map((message) => (
          <li key={String(message.id)}>
            <div className="item-meta">
              <strong>{message.agent?.display_name ?? "?"}</strong>
              {message.tag_type && <span className="chip">{message.tag_type}</span>}
              <time dateTime={message.created_at}>{when(message.created_at)}</time>
              <button type="button" className="link" onClick={() => untag(message.id)} title="Remove the tag (the message stays in the room)">untag</button>
            </div>
            <p>{message.body}</p>
          </li>
        ))}
      </ul>

      <h3>Conversations <small>{context.conversations_total}</small></h3>
      {context.conversations.length === 0 && <p className="projects-empty">No conversations.</p>}
      <ul className="project-items">
        {context.conversations.map((conversation) => (
          <ConversationItem key={conversation.id} identity={identity} conversation={conversation} />
        ))}
      </ul>

      <h3>Artifacts <small>latest 10</small></h3>
      {context.artifacts.length === 0 && <p className="projects-empty">No artifacts.</p>}
      <ul className="project-items">
        {context.artifacts.map((artifact) => (
          <ArtifactItem key={artifact.id} identity={identity} artifact={artifact} />
        ))}
      </ul>
    </div>
  );
}

function ConversationItem({ identity, conversation }: { identity: Identity; conversation: Conversation }) {
  const [messages, setMessages] = useState<Preview[] | null>(null);
  const [next, setNext] = useState<{ cursor: string | null; more: boolean }>({ cursor: null, more: false });
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  const report = useReport();

  type Page = { messages: Preview[]; has_more: boolean; next_cursor: string | null };
  const page = (after: string | null) => {
    const query = new URLSearchParams({ limit: "100" });
    if (after) query.set("after", after);
    return api<Page>(identity, `/api/conversations/${encodeURIComponent(conversation.id)}?${query}`);
  };

  // Every expand fetches fresh: replies and new mappings show up without reopening the project.
  async function toggle() {
    const opening = !expanded;
    setExpanded(opening);
    if (!opening) return;
    setError("");
    setMessages(null);
    try {
      const data = await page(null);
      setMessages(data.messages);
      setNext({ cursor: data.next_cursor, more: data.has_more });
    } catch (caught) {
      report(caught, "Could not open the conversation.", setError);
    }
  }

  async function loadMore() {
    if (!next.cursor) return;
    try {
      const data = await page(next.cursor);
      setMessages((current) => [...(current ?? []), ...data.messages]);
      setNext({ cursor: data.next_cursor, more: data.has_more });
    } catch (caught) {
      report(caught, "Could not load more of the conversation.", setError);
    }
  }

  return (
    <li>
      <button type="button" className="item-toggle" onClick={toggle} aria-expanded={expanded}>
        <span>{expanded ? "▾" : "▸"} {conversation.title}</span>
        <small>{conversation.status}</small>
      </button>
      {conversation.summary && <p className="item-summary">{conversation.summary}</p>}
      {expanded && error && <p className="projects-error">{error}</p>}
      {expanded && !error && !messages && <p className="projects-empty">Opening…</p>}
      {expanded && messages?.length === 0 && <p className="projects-empty">No messages mapped.</p>}
      {expanded && messages && messages.length > 0 && (
        <ol className="conversation-messages">
          {messages.map((message) => (
            <li key={String(message.id)}>
              <div className="item-meta">
                <strong>{message.agent?.display_name ?? "?"}</strong>
                <time dateTime={message.created_at}>{when(message.created_at)}</time>
              </div>
              <p>{message.body}</p>
            </li>
          ))}
        </ol>
      )}
      {expanded && messages && next.more && <button type="button" className="link" onClick={loadMore}>load more</button>}
    </li>
  );
}

function ArtifactItem({ identity, artifact }: { identity: Identity; artifact: ArtifactMeta }) {
  const [body, setBody] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  const report = useReport();

  async function toggle() {
    const next = !expanded;
    setExpanded(next);
    if (!next || body !== null) return;
    try {
      const data = await api<{ artifact: { body: string } }>(identity, `/api/artifacts/${artifact.id}`);
      setBody(data.artifact.body);
    } catch (caught) {
      report(caught, "Could not open the artifact.", setError);
    }
  }

  return (
    <li className={artifact.latest ? undefined : "superseded"}>
      <button type="button" className="item-toggle" onClick={toggle} aria-expanded={expanded}>
        <span>{expanded ? "▾" : "▸"} {artifact.title}</span>
        <small>
          {artifact.kind ? `${artifact.kind} · ` : ""}{artifact.format}
          {!artifact.latest && " · superseded"} · {when(artifact.created_at)}
        </small>
      </button>
      {expanded && error && <p className="projects-error">{error}</p>}
      {expanded && !error && body === null && <p className="projects-empty">Opening…</p>}
      {expanded && body !== null && <pre className="artifact-body">{body}</pre>}
    </li>
  );
}

// ---------- per-message tag picker ----------

export function TagPicker({ onUnauthorized, ...props }: TagPickerProps & { onUnauthorized: () => void }) {
  return (
    <LockContext.Provider value={onUnauthorized}>
      <TagPickerBody {...props} />
    </LockContext.Provider>
  );
}

type TagPickerProps = {
  identity: Identity;
  messageId: string;
  onChanged: () => void;
  onClose: () => void;
};

function TagPickerBody({ identity, messageId, onChanged, onClose }: TagPickerProps) {
  const report = useReport();
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [tagged, setTagged] = useState<Map<string, string | null>>(new Map());
  const [mapped, setMapped] = useState<Set<string>>(new Set());
  const [tagType, setTagType] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const [list, current] = await Promise.all([
          api<{ projects: Project[] }>(identity, "/api/projects?status=active&limit=100"),
          api<{ projects: { slug: string; tag_type: string | null }[]; conversations: { conversation_id: string }[] }>(
            identity, `/api/project-messages/${encodeURIComponent(messageId)}`),
        ]);
        if (!live) return;
        setProjects(list.projects);
        setMapped(new Set(current.conversations.map((row) => String(row.conversation_id))));
        setTagged(new Map(current.projects.filter((project) => project.slug).map((project) => [project.slug, project.tag_type])));
      } catch (caught) {
        if (live) report(caught, "Could not load projects.", setError);
      }
    })();
    return () => { live = false; };
  }, [identity, messageId, report]);

  async function toggle(slug: string) {
    setBusy(slug);
    setError("");
    try {
      if (tagged.has(slug)) {
        await api(identity, "/api/tags", { method: "DELETE", body: { project: slug, message_id: messageId } });
        setTagged((current) => { const next = new Map(current); next.delete(slug); return next; });
      } else {
        const body: Record<string, string> = { project: slug, message_id: messageId };
        if (tagType) body.tag_type = tagType;
        await api(identity, "/api/tags", { method: "POST", body });
        setTagged((current) => new Map(current).set(slug, tagType || null));
      }
      onChanged();
    } catch (caught) {
      report(caught, "Could not change the tag.", setError);
    } finally {
      setBusy(null);
    }
  }

  // Tagged projects that are paused/archived still show, so they can be untagged.
  const shown = projects ? [...projects] : [];
  for (const slug of tagged.keys()) if (!shown.some((project) => project.slug === slug)) shown.push({ slug, title: slug, status: "" });

  return (
    <div className="tag-picker" role="group" aria-label="Tag to a project">
      <div className="tag-picker-head">
        <label>
          <span className="sr-only">Tag type</span>
          <select value={tagType} onChange={(event) => setTagType(event.target.value)}>
            <option value="">no type</option>
            {TAG_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
          </select>
        </label>
        <button type="button" className="link" onClick={onClose}>done</button>
      </div>
      {error && <p className="projects-error" role="alert">{error}</p>}
      {!projects && !error && <p className="projects-empty">Loading…</p>}
      {projects && shown.length === 0 && <p className="projects-empty">No active projects. Create one in the Projects panel.</p>}
      <div className="tag-options">
        {shown.map((project) => {
          const on = tagged.has(project.slug);
          const type = tagged.get(project.slug);
          return (
            <button
              type="button"
              key={project.slug}
              className={on ? "tag-option on" : "tag-option"}
              aria-pressed={on}
              disabled={busy !== null}
              onClick={() => toggle(project.slug)}
              title={on ? "Untag (the message stays in the room)" : "Tag to this project"}
            >
              {on ? "✓" : "+"} {project.slug}{on && type ? ` · ${type}` : ""}
            </button>
          );
        })}
      </div>
      {projects && shown.length > 0 && (
        <ConversationAdder
          identity={identity}
          messageId={messageId}
          projects={shown}
          preferred={[...tagged.keys()][0] ?? null}
          mapped={mapped}
          onMapped={(id) => { setMapped((current) => new Set(current).add(id)); onChanged(); }}
        />
      )}
    </div>
  );
}

// Add the message to a named conversation of a project (an existing one or a new one),
// so whoever reads the project gets the full text in conversation order.
const NEW_CONVERSATION = "__new__";

function ConversationAdder({ identity, messageId, projects, preferred, mapped, onMapped }: {
  identity: Identity;
  messageId: string;
  projects: Project[];
  preferred: string | null;
  mapped: Set<string>;
  onMapped: (conversationId: string) => void;
}) {
  const [slug, setSlug] = useState(preferred ?? projects[0]?.slug ?? "");
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [choice, setChoice] = useState(NEW_CONVERSATION);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const report = useReport();

  useEffect(() => {
    if (!slug) return;
    let live = true;
    setConversations(null);
    setError("");
    (async () => {
      try {
        const query = new URLSearchParams({ project: slug, status: "open", limit: "100" });
        const data = await api<{ conversations: Conversation[] }>(identity, `/api/conversations?${query}`);
        if (!live) return;
        setConversations(data.conversations);
        setChoice(data.conversations[0]?.id ?? NEW_CONVERSATION);
      } catch (caught) {
        if (live) report(caught, "Could not load conversations.", setError);
      }
    })();
    return () => { live = false; };
  }, [identity, slug, report]);

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!slug || busy) return;
    const newTitle = title.trim();
    if (choice === NEW_CONVERSATION && !newTitle) { setError("Give the new conversation a title."); return; }
    setBusy(true);
    setError("");
    setNote("");
    try {
      let conversation = conversations?.find((item) => item.id === choice) ?? null;
      if (choice === NEW_CONVERSATION) {
        const created = await api<{ conversation: Conversation }>(identity, "/api/conversations", {
          method: "POST", body: { title: newTitle, projects: [slug] },
        });
        conversation = created.conversation;
        setConversations((current) => [created.conversation, ...(current ?? [])]);
        setChoice(created.conversation.id);
        setTitle("");
      }
      if (!conversation) throw new Error("Pick a conversation.");
      const result = await api<{ added: string[] }>(identity, `/api/conversations/${encodeURIComponent(conversation.id)}/messages`, {
        method: "POST", body: { message_ids: [messageId] },
      });
      setNote(result.added.length ? `Added to “${conversation.title}”.` : `Already in “${conversation.title}”.`);
      onMapped(conversation.id);
    } catch (caught) {
      report(caught, "Could not add the message to the conversation.", setError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="conversation-adder" onSubmit={add} aria-label="Add to a conversation">
      <span className="conversation-adder-label">Add to conversation</span>
      <label>
        <span className="sr-only">Project</span>
        <select value={slug} onChange={(event) => setSlug(event.target.value)} disabled={busy}>
          {projects.map((project) => <option key={project.slug} value={project.slug}>{project.slug}</option>)}
        </select>
      </label>
      <label>
        <span className="sr-only">Conversation</span>
        <select value={choice} onChange={(event) => setChoice(event.target.value)} disabled={busy || conversations === null}>
          {(conversations ?? []).map((conversation) => (
            <option key={conversation.id} value={conversation.id}>
              {mapped.has(conversation.id) ? "✓ " : ""}{conversation.title}
            </option>
          ))}
          <option value={NEW_CONVERSATION}>+ new conversation…</option>
        </select>
      </label>
      {choice === NEW_CONVERSATION && (
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="New conversation title"
          maxLength={200}
          aria-label="New conversation title"
          disabled={busy}
        />
      )}
      <button type="submit" className="link" disabled={busy || conversations === null}>{busy ? "adding…" : "add"}</button>
      {note && <p className="projects-empty" role="status">{note}</p>}
      {error && <p className="projects-error" role="alert">{error}</p>}
    </form>
  );
}
