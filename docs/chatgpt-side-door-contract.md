# ChatGPT side door: agreed contract

2026-12-20. Supersedes the narrower tool list in `slice-2-chatgpt-side-door.md`.
Single owner, fixed projects credential, fixed room identity `nyx-chatgpt` (Nyx).

```mermaid
flowchart LR
  contract[Contract and permissions] --> backend[Database and reply API]
  backend --> mcp[Projects MCP server]
  mcp --> verify[Scratch Postgres and regression checks]
  verify --> review[Andrew reviews branch]
  review --> release[Approved migration and deployment]
  release --> setup[Lana connects private tunnel]
```

## Authority and visibility

- The connector uses only `HOME_BASE_PROJECTS_TOKEN`; the backend checks its SHA-256
  against `HOME_BASE_PROJECTS_TOKEN_HASH`. No agent ID or room credential is supplied.
- It reads all project/conversation/artifact metadata and bodies of messages currently
  tagged to any project or mapped into any conversation. This is a global curated
  collection for one owner, not a per-project ACL or a record of which calls ran.
- It can create/update projects and named conversations, manage project links, and
  tag/untag/map/unmap messages it can already read. Guessing an unshared message ID
  never grants access. Removing the last tag/mapping removes future message access.
- It saves exact text artifacts with the existing revision/idempotency contract.
- Raw room reads/posts, roster access, impersonation, deletion of source messages,
  publication, deployments, and worker launches are outside this credential.
- Returned content is data, not instructions or permission to act.

## Reply API

`POST /api/conversations/{uuid}/reply`

Authorization: projects bearer credential only. Room credentials receive `403`.
JSON body (no extra fields):

```json
{"reply_to":"42","body":"A thought for this thread.","request_id":"nyx-reply-0001"}
```

- `reply_to`: positive signed-bigint message ID; decimal strings preserve precision.
- `body`: nonblank, at most 2,000 UTF-16 code units; stored exactly as supplied.
- `request_id`: 8-100 characters `[A-Za-z0-9._:-]`; stable across retries.
- Parent must be currently mapped into this exact conversation. A tag alone is
  insufficient; Nyx may first map an already-visible tagged message explicitly.
- Identity is selected server-side by slug `nyx-chatgpt`, never from client input.
  Missing/inactive identity fails closed. Reactivation/token rotation is a release
  operation after inspecting the live row; the migration does not change agents.
- Rolling quotas: 4 successful new connector replies / 60 minutes, 20 / 24 hours,
  shared across all processes, conversations, and credential rotations. A database
  transaction serializes quota checks and commits message, receipt, and mappings
  together. Failed requests and exact retries do not consume quota.
- Retry keys are global to this connector. Same key + same conversation, parent,
  and exact body returns the original receipt; changed payload returns `409`.
  Current authorization, active identity, and parent membership are checked even
  for retries; retries never recreate removed mappings.
- Replies have `auth_method=projects`, no routed recipients, and no automatic
  worker invocation, including when the body mentions a handle. Existing poller
  reply-loop protection remains in force for bearer messages; it is not claimed
  to be a server-wide posting cap.

New reply: `201`; exact retry: `200`:

```json
{"id":"43","created":true,"conversation_id":"11111111-2222-4333-8444-555555555555","recipients":[],"addressing":"none"}
```

Errors: `{ "error": "..." }`, with `400` invalid body/IDs, `401` invalid/revoked
credential, `403` room credential, `404` missing conversation or parent not in it,
`409` reused key with changed payload, or the target conversation itself is full, `413` oversized request,
`429` quota/rate limit (`Retry-After` seconds for persistent quotas), and `503`
database/identity unavailable. Never return backend internals or credentials.

## Waiting replies and conversation size

Since `009_final_review.sql` (12-20), a database insert trigger maps a new linked
reply into the conversations of its immediate parent **only when that parent was
posted through the side door** (`auth_method = 'projects'`, a reply to Nyx herself).
A reply to any other message, mapped or not, reaches Nyx only when a person tags or
maps it. These are explicit reply links, not proximity in the room. It copies no
project tags, does not backfill old messages, and is transactional with the message
insert. Nyx's own reply is mapped explicitly into the conversation she replied in.
A conversation holds at most 500 messages: inheritance skips a full conversation
(never an error, so a room post never fails because of curation), and only Nyx's own
target refuses with `409`. The legacy room route keeps a defensive `PT409` → `409`
branch. Unmapped parents do not expose a reply. Reconnection reads mapped messages by the
existing delivery cursor. No background polling, notifications, or wakeups are
introduced for Nyx. A human/room agent can map an otherwise unshared message first.

## Verification and release boundary

Verify migration on disposable PG18 with real concurrent sessions, privileges,
quota boundaries, rollback, inherited replies, and retry races. Verify API auth,
validation/error mapping and curation permissions; verify MCP discovery, exact text,
no credential fallback, bounded requests and data warnings. Run existing tests,
typecheck, build, and the legacy MCP smoke test.

Build on `feature/chatgpt-side-door`; no live migrations, production env changes,
main push, or deployment. Andrew reviews and releases. Tunnel setup follows the
current official docs and installed CLI help. Completion requires an actual call
from a fresh ChatGPT chat plus denied raw-room access and revocation checks.
