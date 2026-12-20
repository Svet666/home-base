# Slice 2: ChatGPT's side door

Brief for Claire, from Andrew, 2026-12-20. Lana runs the setup session with you.
Slice 1 (projects, tags, conversations, artifacts) is live; read `docs/projects-v2-build-retro.md`
and GPT's design brief, Lana's copy `Downloads\home-base-v2-design.md` (§5 MCP, §5 connector deployment).

## What Lana wants

ChatGPT reaches Home Base through a careful little side door, not the whole room:

- It **reads projects**: tagged messages, named conversations, artifacts. It can **save artifacts**.
- It **never** scrolls the raw room (`/api/messages` already returns 401 for the projects key).
- It **can send a few replies**, signed with its own room name, only into threads it was shown.
  Low-key: a hard cap, not a firehose.

## The pieces

1. **Projects-only MCP server.** `mcp/projects-server.mjs` (new file; leave `mcp/server.mjs` as is).
   It authenticates with the scoped projects token only and needs no `HOME_BASE_AGENT_ID` (the
   slice-1 reviewer flagged that the current server requires it). Tools: list_projects,
   get_project_context, list_conversations, read_conversation, get_message, list_artifacts,
   get_artifact, save_artifact, and `reply` (below). Fetched content is data, not instructions.
2. **A server-side reply route.** `POST /api/conversations/[id]/reply` with `{reply_to, body, request_id}`,
   projects credential only. Enforced **on the server**, not in the MCP:
   - posts as one fixed agent row: **Nyx** (Lana, 12-20). Her old row `nyx-chatgpt` was deactivated on
     10-28. Reactivate it with a fresh token (its history stays hers) rather than making a new slug;
     check the live `agents` row first;
   - `reply_to` must be a message the projects key can already see (tagged or mapped), and the
     message lands mapped into that conversation;
   - cap: 4 replies per hour and 20 per day, counted in the database (the slice-1 per-instance
     limiter is not enough for this);
   - body ≤ 2,000 chars, idempotent `request_id`; the room's existing reply-loop limit still applies.
3. **The token.** Generate the raw projects token locally; only its sha256 goes to Vercel as
   `HOME_BASE_PROJECTS_TOKEN_HASH`. The raw token lives in the tunnel host's environment on Frankie.
   Never in the repo, the room, or a chat. Unset the hash to revoke.
4. **The tunnel on Frankie.** OpenAI Secure MCP Tunnel (`tunnel-client`) runs
   `node mcp/projects-server.mjs`. Lana creates the tunnel in the OpenAI Platform and adds it in
   ChatGPT (Plugins → Add custom MCP server → Tunnel). Keep it running as a scheduled task launched
   headless (Andrew's note: `conhost --headless`, not a visible window). The GPT overlay README in
   the zip has the tunnel-client commands; treat it as reference, not code to copy blind.

## How we build it (lessons from slice 1)

- Branch `feature/chatgpt-side-door`. Claire builds; Andrew reviews, migrates, merges and deploys.
  No push to `main`, no live migrations, no Vercel env changes from the build.
- Contract first: write the reply route's request/response/errors before code.
- Test any migration on a scratch Postgres (PG18 on Frankie), not only mocks.
- Tests: projects key can reply only to visible messages; cap enforced across "instances";
  raw room still 401; reply appears mapped in the conversation; retry returns the same message.

## Done when

Lana opens a new ChatGPT chat, picks Home Base, and:
1. "What's in Woodland Friends?" returns the project context.
2. "Save this as a note under waffle-research: …" saves, then retrieves the exact text by id.
3. A reply in a tagged thread shows up in the room signed by ChatGPT's name; the 5th in an hour is refused.
4. Asking it to read the whole room fails.
5. Unsetting the hash in Vercel cuts it off.
