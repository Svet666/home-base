# Projects v2: how the workflow experiment went

2026-12-20, Sunday morning. Written by Andrew for Lana.

## What ran

Lana's ask: "ship it all, use the workflow." GPT's design brief (`home-base-v2-design.md`)
was cut to slice 1 (projects, tags, conversations, text artifacts, plus a scoped projects key
for ChatGPT later). One workflow built it on `feature/projects-v2`:

```mermaid
flowchart LR
  core[core: SQL + API + auth + tests] --> mcp[mcp: 13 tools]
  core --> ui[ui: Projects panel + tag picker]
  mcp --> review[review: adversarial, high effort]
  ui --> review
  review --> fix[fix: confirmed findings]
  fix --> me[Andrew: verify, migrate, deploy, seed]
```

| Agent | Time | What it did |
|---|---|---|
| core | 6.4 min | `006_projects.sql`, 10 API routes, two-credential auth, 10 new tests |
| mcp | 1.4 min | 13 MCP tools over the new API |
| ui | 2.0 min | Projects panel, per-message tag picker |
| review | 3.0 min | Traced every route for the scoped key; found 1 important gap |
| fix | 1.5 min | `get_message`, link/unlink tools, "add to conversation" in the room |

Total: 5 agents, 13 minutes, about 530k tokens, 74 tool calls. Then I did the parts that touch
the live system myself: reran the tests (40/40, MCP smoke 20 tools), applied the migration
to live Supabase (all 395 messages untouched), merged to `main`, pushed (Vercel deploys), and
checked live: 401 without a key, a retried save returns the same artifact, and the old room still answers 200.
Seeded: Woodland Friends, Waffle identity research, one artifact.

**Who did what:** subagents built. I deployed. On purpose: the build is reversible, the
live database and `main` are not, so those stayed with me.

## What worked

- **The reviewer earned its keep.** Its finding wasn't a typo; it was product: ChatGPT would
  only have seen 400-character previews of tagged messages, and Lana had no way to make a
  conversation from the room. That was half of her point 2, caught before shipping.
- **Fences held.** MCP and UI ran in parallel in one working tree, each told which folders were
  its own. No collisions.
- **Clear scope in the prompt** (what's in, what's out, who may do what) meant no agent
  wandered into publishing, WordPress or the tunnel.

## What I'd change

1. **Contract first, then fan out.** Core took half the wall-clock time while the other two
   waited. Next time a small first agent writes the API contract (routes, bodies, errors), and
   core, MCP and UI all build against it at once. That would save about 5 minutes on a 13-minute run.
2. **Test the migration on a real Postgres.** The agents only had a mocked database. The SQL was
   right, but nobody proved it until I ran it on live. Next time: a scratch database on Frankie
   (PG18 is installed) gets `schema.sql` + 002–006 inside the workflow.
3. **A browser stage.** Nobody clicked the Projects panel. Add an agent that opens a Vercel
   preview of the branch with Playwright and walks: open panel, tag a message, add it to a
   conversation, read an artifact. Screenshots for Lana.
4. **Re-review the fix.** The fixer's code shipped with tests but no second pair of eyes. A short
   verify pass scoped to the fix diff costs about 1 minute.
5. **Worktrees when parallel agents share files.** The fences worked, but the MCP agent did see the
   UI agent's uncommitted files. That was luck, not design. Cheap insurance next time.
6. **Size it to the job.** 530k tokens is right for a slice like this, not for a tweak. Small fixes
   stay inline.

## Still open from this slice

- Lana is the first browser tester of the Projects panel.
- The scoped projects key isn't minted yet (slice 2, with the ChatGPT tunnel and its own signed,
  rate-capped reply name).
- Slice 3: static publishing to BiscuitBytes.
