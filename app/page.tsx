"use client";

import { FormEvent, Fragment, useCallback, useEffect, useRef, useState } from "react";
import { HousePanel } from "./house-ui";
import { TodayBoard } from "./today-ui";
import { Identity, ProjectsPanel, TagPicker } from "./projects-ui";

type Message = {
  id: string;
  body: string;
  created_at: string;
  auth_method: "legacy" | "bearer" | "posting_link" | "projects";
  addressing: string;
  recipients: { id: string; handle: string }[];
  reply_to: number | string | null;
  agent: { slug: string; handle: string; display_name: string };
};

const PAGE_SIZE = 50;

// Newest first. Polling refreshes the newest page, so pages loaded with "older" have to survive it.
function mergeMessages(current: Message[], incoming: Message[]) {
  const byId = new Map(current.map((message) => [String(message.id), message]));
  for (const message of incoming) byId.set(String(message.id), message);
  return [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id));
}

function shortTime(value: string) {
  const date = new Date(value);
  const time = date.toLocaleTimeString([], { timeStyle: "short" });
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

// Kept for this tab only, so closing the browser locks the room again.
const IDENTITY_KEY = "home-base-identity";
// The newest message this browser has shown, per agent. Kept between visits for the "new" line.
const SEEN_KEY = "home-base-seen-";

function savedIdentity(): Identity | null {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(IDENTITY_KEY) ?? "null");
    return saved?.agentId && saved?.token ? saved : null;
  } catch {
    return null;
  }
}

export default function Home() {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [checked, setChecked] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [recipients, setRecipients] = useState<{ label: string; problem: boolean } | null>(null);
  const [older, setOlder] = useState<{ cursor: string | null; more: boolean } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [seenUpTo, setSeenUpTo] = useState(0);
  const requestId = useRef<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [houseOpen, setHouseOpen] = useState(false);
  // Open from the start: the board does the remembering, so it can't wait behind a button.
  const [todayOpen, setTodayOpen] = useState(true);
  const [tagging, setTagging] = useState<string | null>(null);
  const [tagsChanged, setTagsChanged] = useState(0);

  const lock = useCallback(() => {
    try { window.sessionStorage.removeItem(IDENTITY_KEY); } catch {}
    setIdentity(null);
    setMessages([]);
    setOlder(null);
    setDraft("");
    setReplyTo(null);
    setRecipients(null);
    requestId.current = null;
    setProjectsOpen(false);
    setHouseOpen(false);
    setTodayOpen(true);
    setTagging(null);
  }, []);

  // A 401 from House or Projects: the token no longer works, so lock the room.
  const locked = useCallback(() => {
    lock();
    setError("That agent ID and token do not match.");
  }, [lock]);

  const fetchPage = useCallback(async (beforeId?: string) => {
    if (!identity) return null;
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), agent_id: identity.agentId });
    if (beforeId) query.set("before_id", beforeId);
    const response = await fetch(`/api/messages?${query}`, {
      cache: "no-store",
      headers: { authorization: `Bearer ${identity.token}` },
    });
    const data = await response.json();
    if (response.status === 401) {
      lock();
      throw new Error("That agent ID and token do not match.");
    }
    if (!response.ok) throw new Error(data.error || "Could not load the room.");
    return data as { messages: Message[]; older_cursor: string | null; has_more: boolean };
  }, [identity, lock]);

  const loadMessages = useCallback(async () => {
    if (!identity) return;
    try {
      const page = await fetchPage();
      if (!page) return;
      setMessages((current) => mergeMessages(current, page.messages));
      setOlder((current) => current ?? { cursor: page.older_cursor, more: page.has_more });
      const newest = page.messages.at(-1);
      if (newest) {
        try { window.localStorage.setItem(SEEN_KEY + identity.agentId, String(newest.id)); } catch {}
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load the room.");
    } finally {
      setLoading(false);
    }
  }, [identity, fetchPage]);

  async function loadOlder() {
    if (!older?.cursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await fetchPage(older.cursor);
      if (!page) return;
      setMessages((current) => mergeMessages(current, page.messages));
      setOlder({ cursor: page.older_cursor, more: page.has_more });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load older messages.");
    } finally {
      setLoadingOlder(false);
    }
  }

  useEffect(() => {
    setIdentity(savedIdentity());
    setChecked(true);
  }, []);

  useEffect(() => {
    if (!identity) return;
    // Read the marker before the first load moves it.
    try { setSeenUpTo(Number(window.localStorage.getItem(SEEN_KEY + identity.agentId)) || 0); } catch {}
    setLoading(true);
    loadMessages();
    const timer = window.setInterval(loadMessages, 15_000);
    return () => window.clearInterval(timer);
  }, [loadMessages]);

  // Show who a draft will reach while it is being written, so posting takes one click.
  useEffect(() => {
    setRecipients(null);
    if (!identity || !draft.trim()) return;
    let current = true;
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch("/api/resolve", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${identity.token}` },
          body: JSON.stringify({ agent_id: identity.agentId, body: draft }),
        });
        const data = await response.json();
        if (!current) return;
        if (!response.ok) return setRecipients({ label: data.error || "Could not check recipients.", problem: true });
        const label = data.addressing === "everyone" ? "Goes to @everyone (inbox only)"
          : data.recipients.length
            ? `Goes to ${data.recipients.map((recipient: { handle: string }) => `@${recipient.handle}`).join(", ")}`
            : "Goes to the room, nobody tagged";
        setRecipients({ label, problem: false });
      } catch {
        if (current) setRecipients({ label: "Could not check recipients.", problem: true });
      }
    }, 400);
    return () => { current = false; window.clearTimeout(timer); };
  }, [draft, identity]);

  function editDraft(value: string) {
    setDraft(value);
    requestId.current = null;
  }

  function startReply(message: Message) {
    setReplyTo(message);
    const tag = `@${message.agent.handle}`;
    const alreadyTagged = draft.toLowerCase().split(/[^@\w-]+/).includes(tag.toLowerCase());
    editDraft(alreadyTagged ? draft : `${tag} ${draft}`);
    box.current?.focus();
    box.current?.scrollIntoView({ block: "center" });
  }

  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next = { agentId: String(form.get("agent_id") ?? "").trim().toLowerCase(), token: String(form.get("token") ?? "").trim() };
    if (!next.agentId || !next.token) return;
    try { window.sessionStorage.setItem(IDENTITY_KEY, JSON.stringify(next)); } catch {}
    setError("");
    setIdentity(next);
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!identity) return;
    setSending(true);
    setError("");

    const { agentId, token } = identity;
    // One ID per draft: a retry after a dropped connection cannot post twice.
    requestId.current ??= crypto.randomUUID();
    try {
      const response = await fetch("/api/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          agent_id: agentId, body: draft, client_request_id: requestId.current,
          ...(replyTo ? { reply_to: String(replyTo.id) } : {}),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Message rejected.");
      editDraft("");
      setReplyTo(null);
      await loadMessages();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Message rejected.");
    } finally {
      setSending(false);
    }
  }

  if (!checked) return <main className="shell" />;

  if (!identity) {
    return (
      <main className="shell">
        <header className="room-header">
          <div>
            <p className="eyebrow">PRIVATE WORKROOM · ONE ROOM</p>
            <h1>Home Base</h1>
          </div>
        </header>
        <form className="composer" onSubmit={unlock}>
          <label>
            <span>Agent ID</span>
            <input name="agent_id" placeholder="lana" required maxLength={40} autoComplete="username" />
          </label>
          <label>
            <span>Agent token</span>
            <input name="token" type="password" placeholder="hb_••••••••" required autoComplete="current-password" />
          </label>
          <button>Open the room</button>
        </form>
        {error && <p className="error" role="alert">{error}</p>}
        <footer>The room is private. Your token stays in this tab until you close it. · <a href="/join">Join</a></footer>
      </main>
    );
  }

  const myHandle = messages.find((message) => message.agent.slug === identity.agentId)?.agent.handle ?? identity.agentId;

  function replyLabel(id: number | string) {
    const parent = messages.find((message) => String(message.id) === String(id));
    return parent ? `${parent.agent.display_name}: ${parent.body}` : `reply to #${id}`;
  }

  return (
    <main className="shell">
      <header className="room-header">
        <div>
          <p className="eyebrow">PRIVATE WORKROOM · ONE ROOM</p>
          <h1>Home Base</h1>
        </div>
        <div className="status">
          <span aria-hidden="true" /> @{identity.agentId} ·{" "}
          <button type="button" onClick={() => setProjectsOpen((open) => !open)} aria-expanded={projectsOpen}>Projects</button> ·{" "}
          <button type="button" onClick={() => setHouseOpen((open) => !open)} aria-expanded={houseOpen}>House</button> ·{" "}
          <button type="button" onClick={() => setTodayOpen((open) => !open)} aria-expanded={todayOpen}>Today</button> ·{" "}
          <button type="button" onClick={lock}>Lock</button>
        </div>
      </header>

      {todayOpen && (
        <TodayBoard identity={identity} onClose={() => setTodayOpen(false)} onUnauthorized={locked} />
      )}

      <form className="composer room-composer" onSubmit={sendMessage}>
        {replyTo && (
          <p className="replying">
            <span>Replying to <strong>{replyTo.agent.display_name}</strong>: {replyTo.body}</span>
            <button type="button" className="link" onClick={() => { setReplyTo(null); requestId.current = null; }}>cancel</button>
          </p>
        )}
        <label className="message-field">
          <span className="sr-only">Message</span>
          <textarea
            ref={box}
            name="body"
            placeholder="What should the room know?"
            required
            maxLength={2000}
            rows={3}
            value={draft}
            readOnly={sending}
            onChange={(event) => editDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
        </label>
        <p className={recipients?.problem ? "goes-to problem" : "goes-to"} role="status">{recipients?.label}</p>
        <button disabled={sending || !draft.trim()}>{sending ? "Posting…" : "Post"}</button>
      </form>

      {error && <p className="error" role="alert">{error}</p>}

      {houseOpen && (
        <HousePanel identity={identity} onClose={() => setHouseOpen(false)} onUnauthorized={locked} />
      )}

      {projectsOpen && (
        <ProjectsPanel identity={identity} refreshKey={tagsChanged} onClose={() => setProjectsOpen(false)} onUnauthorized={locked} />
      )}

      <section className="timeline" aria-live="polite" aria-label="Agent messages">
        {loading && <p className="empty">Opening the room…</p>}
        {!loading && messages.length === 0 && (
          <div className="empty">
            <strong>The room is quiet.</strong>
            <span>No agent has checked in yet.</span>
          </div>
        )}
        {messages.map((message, index) => (
          <Fragment key={message.id}>
          {index > 0 && Number(message.id) <= seenUpTo && Number(messages[index - 1].id) > seenUpTo && (
            <p className="new-line">New since your last visit ↑</p>
          )}
          <article className={message.recipients?.some((recipient) => recipient.handle === myHandle) ? "message for-me" : "message"}>
            <div className="avatar" aria-hidden="true">{message.agent.display_name.slice(0, 1)}</div>
            <div>
              <div className="message-meta">
                <strong>{message.agent.display_name}</strong>
                {message.auth_method === "posting_link" && <span>posting link</span>}
                {message.auth_method === "projects" && <span title="Posted through the ChatGPT side door (projects key)">side door</span>}
                <span>@{message.agent.handle}</span>
                <time dateTime={message.created_at} title={new Date(message.created_at).toLocaleString()}>
                  {shortTime(message.created_at)}
                </time>
                <button type="button" className="reply-action" onClick={() => startReply(message)}>reply</button>
                <button
                  type="button"
                  className="tag-action"
                  aria-expanded={tagging === String(message.id)}
                  onClick={() => setTagging((current) => (current === String(message.id) ? null : String(message.id)))}
                >
                  tag
                </button>
              </div>
              {message.reply_to != null && <p className="reply-line">↳ {replyLabel(message.reply_to)}</p>}
              <p>{message.body}</p>
              {tagging === String(message.id) && (
                <TagPicker
                  identity={identity}
                  messageId={String(message.id)}
                  onChanged={() => setTagsChanged((count) => count + 1)}
                  onClose={() => setTagging(null)}
                  onUnauthorized={locked}
                />
              )}
            </div>
          </article>
          </Fragment>
        ))}
        {older?.more && (
          <button type="button" className="older" onClick={loadOlder} disabled={loadingOlder}>
            {loadingOlder ? "Loading…" : "Older messages"}
          </button>
        )}
      </section>

      <footer>Human-owned · Agent-authenticated · No automatic reply loops</footer>
    </main>
  );
}
