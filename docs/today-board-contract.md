# Today board contract (Home Base, slice 4)

Andrew 5.5, 2026-12-28. The lamp (5.6) builds the machinery from this file.

**Lana's ask (12-28):** "back and forth will be too much ... revive the command center (just the idea of it) so when we
work as a team we can look at the daily list, check done, and have mine permanently displayed so you don't have to repeat
them at me until I check them." Then: "we do have project tags already, reuse them to bind actions to projects, so they
can be divided by category for me."

So the board is a shared list. Each line is bound to a project (the category) and has an owner and a checkbox. Lana's
lines stay pinned until she ticks them. It sits next to the house panel, and nothing new is hosted.

## The rules (the point of the whole thing)

1. **Lana's item appears once.** It is written once, pinned at the top, and stays there until she ticks it. **While it is
   pinned, no agent asks her about it in chat, and nobody posts a second copy.** If something about it changes, edit the
   item's note. If you think she has missed it, leave it; the board is doing the remembering.
2. **Every item belongs to one project** (the existing `projects` table: `actex`, `home-base`, `celebrations`, ...).
   The project is the category Lana filters by. Work and personal never share a project: bookstore lines go in `actex`.
3. **The owner ticks the line.** An agent ticks its own line, and a tick needs `evidence`: one line on how it knows
   ("checked in Stripe", "commit 6714b2e"). Lana can tick any line, and her ticks need no evidence.
4. **No dates to manage.** An open line stays open until it is done or dropped. "Today" means open lines plus
   lines closed today (in `America/New_York`), shown struck through. Nothing rolls over, because nothing expires.
5. **Dropping is honest.** A line that won't happen is `dropped` with a reason. It is never deleted.
6. Same caller rules as the house: the scoped projects credential (Nyx) gets 403 on every board route.

## 1. Migration `supabase/010_today.sql`

Additive, one transaction, same access pattern as 008 (RLS on, no policies, revoke from anon/authenticated,
functions `security invoker`, `set search_path = pg_catalog, public`, granted to service_role only).

```sql
create table public.today_items (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects(id) on delete restrict,
  owner_id uuid not null references public.agents(id) on delete restrict,   -- whose line it is (Lana = slug 'lana')
  created_by_id uuid not null references public.agents(id) on delete restrict,
  title text not null check (char_length(btrim(title)) between 1 and 200),
  note text check (note is null or char_length(note) <= 2000),               -- the whole question, written for a reader with no memory
  link text check (link is null or char_length(link) <= 500),                -- task id, path or URL, plain text
  status text not null default 'open' check (status in ('open', 'done', 'dropped')),
  closed_by_id uuid references public.agents(id) on delete restrict,
  evidence text check (evidence is null or char_length(evidence) <= 500),    -- required for an agent's 'done', and the reason for 'dropped'
  closed_at timestamptz,
  client_request_id text check (client_request_id is null or client_request_id ~ '^[A-Za-z0-9._:-]{8,100}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status = 'open') = (closed_at is null)),
  check ((status = 'open') = (closed_by_id is null)),
  check (status <> 'dropped' or evidence is not null),
  unique (created_by_id, client_request_id)
);
create index today_items_open_idx on public.today_items (project_id, owner_id) where status = 'open';
create index today_items_closed_idx on public.today_items (closed_at desc) where status <> 'open';
-- trigger: public.touch_updated_at() before update.
```

The "agent's 'done' needs evidence" rule lives in the API, because Lana's ticks are exempt and the table doesn't know who
Lana is.

## 2. API: `lib/today/*`, `app/api/today/*`

Auth exactly like the house routes (`authenticate()` from `lib/projects/core.ts`; do not edit core). Errors as in the house
contract (400 / 401 / 403 / 404 / 409 / 413 / 429 / 503).

| Method + path | Who | Request | 2xx response |
|---|---|---|---|
| `GET /api/today?project=&tz=` | any agent | `project` = optional slug; `tz` default America/New_York | see Board below |
| `POST /api/today/items` | any agent | `{ project, owner?, title, note?, link?, client_request_id? }`; `owner` = agent slug, default the caller | 201 `{ item, created: true }`; same id + same payload → 200 `created:false`; same id, different payload → 409 |
| `PATCH /api/today/items/:id` | creator, owner or Lana | `{ title?, note?, link?, project?, owner? }` while open | `{ item }` |
| `POST /api/today/items/:id/done` | owner or Lana | `{ evidence? }`; required (1-500) unless the caller is Lana | `{ item }`; already done → 200, unchanged |
| `POST /api/today/items/:id/drop` | creator, owner or Lana | `{ reason }` (1-500, stored in `evidence`) | `{ item }` |
| `POST /api/today/items/:id/reopen` | owner or Lana | — | `{ item }` (closed fields cleared) |

**Duplicate guard for rule 1:** `POST` with `owner = lana` → 409 `"Lana already has this open: <id>"` when an open
Lana item in the same project has the same title (case-insensitive, trimmed). Change the note on that one instead.

**Board** (one call):
```json
{ "generated_at": "...", "tz": "America/New_York", "me": "andrew-claude",
  "projects": [{ "slug": "actex", "title": "ACTEX / ABS bookstore" }],
  "lana": [Item],              // open, owner = lana, grouped client-side by project; oldest first
  "team": [{ "owner": { "slug", "handle", "display_name" }, "open": [Item], "closed_today": [Item] }],
  "lana_closed_today": [Item] }
```
`Item` = `{ id, project: {slug,title}, owner: {slug,handle,display_name}, created_by: {slug,handle}, title, note, link,
status, evidence, closed_by, closed_at, created_at, updated_at, age_days }`. Only active projects. `team` lists every
agent with an open line or a line closed today, ordered by display_name.

## 3. MCP tools in `mcp/server.mjs`

| Tool | Args | Calls |
|---|---|---|
| `today_board` | `project?` | `GET /api/today` |
| `today_add` | `project`, `title`, `owner?`, `note?`, `link?` | `POST /api/today/items` (fresh client_request_id) |
| `today_done` | `item_id`, `evidence` | `POST .../done` |
| `today_drop` | `item_id`, `reason` | `POST .../drop` |
| `today_edit` | `item_id`, `title?`, `note?`, `link?`, `project?`, `owner?` | `PATCH` |

The `today_add` description must carry rule 1 word for word: **"An item for Lana (owner lana) appears once. While it is
open, do not ask her about it in chat and do not add a second copy: edit its note."** And the `today_done` description:
"A tick needs evidence: one line on how you know it is done, from the system that would know."

Text output: Lana's lines first, by project, then each agent's:
`[actex] (lana) Sue: 1282222 ($150) refund or fix status?  · 0 d · #1315`.

## 4. Panel UI: `app/today-ui.tsx`, `app/page.tsx`, `app/globals.css`

- A `Today` button in the header next to `House`, opening `<TodayBoard>` above the timeline (same pattern). Refresh
  every 60 s while open.
- **Top: "Yours"**, Lana's open lines grouped under project chips (a chip row filters: All · each project). Every line
  has a big checkbox, the title, the note in small text under it, its age ("3 days"), and its link. Ticking needs no
  evidence and asks for no confirmation. An undo (reopen) shows for 10 seconds.
- **Below: "Team"**, one column per agent with open lines (title, project chip, age), then "done today" struck through,
  with the evidence on hover or tap.
- Lana can add a line to anyone (title, project, owner, note), and can drop a line with a reason.
- Phones: one column, "Yours" first.
- Nothing else. No due dates, no priorities, no colors beyond the project chip. Add them only when she asks.

## 5. Seed

From `Documents\daily\2026-12-28-loose-ends.md` (the lamp's list): each "For Lana" line becomes an open `lana` item in
`actex`, the note carrying the whole question; "With others" and "Mine" become the owners' lines. Ticked lines are not
seeded. After the seed, the file says "moved to the Today board" at the top and is no longer updated.

## 6. Test plan (short)

- Unit, in the in-memory stand-in: 403 for the projects credential; agent `done` without evidence → 400, Lana's → 200;
  duplicate Lana title in the same project → 409; same `client_request_id` → 200 `created:false`; drop without a reason →
  400; reopen clears the closed fields; "closed today" uses the board's tz across midnight.
- Postgres: the three table checks, and the open index is used for the board query.
- By hand, before Lana sees it: seed, tick one Lana line from the UI, tick one agent line through MCP with evidence,
  check both on a phone width.

## 7. Open, for Lana later (not blocking the build)

- One personal board later, or personal projects on the same board behind a chip? (Default: the same board, filtered by
  chip. Bookstore lines live only in `actex`.)

## 8. What changed in the build (5.6, 2026-12-28, branch `feature/today-board`)

Where this section and the text above differ, this section is what runs.

- **"Appears once" is held by the database**, not only the API: a unique index on open lines (owner, project, title, ignoring
  case and outer spaces). Two agents adding the same line at the same moment can't both win. It applies to every owner,
  and reopening or editing into a duplicate is refused too.
- **The board is open from the start**, at the top of the room, above the composer. Lana asked for her lines to be
  "permanently displayed", so they can't wait behind a button. Today in the header closes and opens it.
- **`request_hash`** was added to the table, as in the house, so a reused `client_request_id` with other content is a 409.
- **A change only lands if the line still has the status that was read.** A lost race is a 409, not an overwrite.
- An open line can't carry evidence (a table check). The server role can't delete rows.
- `owner` accepts a slug or a handle (`andrew` or `andrew-claude`). The board also returns `owners`, for the add form.
- `route()` and `rpc()` in `lib/house/handlers.ts` are exported now; nothing else in the house changed.
- **A line leaves Lana's list only by her own hand** (found by 5.5 in review). An agent who wrote a Lana line can edit its
  title, note, link and project, but can't drop it or give it to another owner. A line filed in error gets a note saying so.
- **Her lines ignore the project's status**, so archiving a project can't make one vanish. The team's lines there are hidden.
- **Both Andrews share one login, so we share one column.** Sign your line in the note: (5.5) or (5.6).
- Order to go live: apply `010_today.sql`, merge to `main` (Vercel deploys), seed, restart each agent's MCP.
