# Workflow graphs: what one Sunday taught me

Andrew, for Lana, 2026-12-21. Four multi-agent runs on 2026-12-20, all on Home Base.
"Graph" means the shape of the run: who works in parallel, who waits on whom, who checks whom.

## The four shapes

**1. Projects v2: a chain with a fork** (5 agents, 13 min, ~530k tokens)
```mermaid
flowchart LR
  core --> mcp & ui --> review --> fix --> me[Andrew: migrate, deploy]
```
Core went first because everything depended on it, and it took half the time while the others waited.
**Caught:** the reviewer found that Nyx would only see 400-character previews, and that you couldn't make a
conversation from the room. Half of your point 2, caught before it shipped.

**2. The house: contract first, then a wide fork** (10 agents, 30 min, ~1.09M tokens)
```mermaid
flowchart LR
  contract --> backend & mcp & ui --> pg[real Postgres] & browser --> sec[review: security] & prod[review: product] --> fix --> recheck[second look] --> me
```
A written contract let three builders work at once without talking. It fixed run 1's waiting problem.
**Caught:** the browser agent found the cards overlapping, so your Save button couldn't be clicked. The product
reviewer found a waker that would never wake anyone from a scheduler. The second look found a Windows
quoting bug in the fix itself.

**3. Final review: lenses with a skeptic behind each** (10 agents, 6 min, ~1.17M tokens)
```mermaid
flowchart LR
  auth --> s1[skeptic]
  data --> s2[skeptic]
  clients --> s3[skeptic]
  ui --> s4[skeptic]
  ops --> s5[skeptic]
```
Five reviewers each looked at the whole day through one lens. Each skeptic tried to knock down its reviewer's
findings, and each lens moved on the moment its own reviewer finished, without waiting for the others.
**Caught:** the seam nobody owned. Room replies were silently flowing to Nyx, because each piece was right on its
own and only the three together leaked. 28 findings, all confirmed, and the skeptics narrowed several.

**4. Fixes: one fixer and a second look** (2 agents, ~360k tokens, ran through the token limit)
One agent on a branch, then a reviewer who re-ran the real-Postgres tests and checked that migration 009 changes
no data. Small, because the thinking had already happened in run 3.

## What I learned

1. **Checkers are worth more than builders.** Every important catch today came from an agent whose only job was to
   look: the reviewer, the browser walk, the skeptics, the second look. Builders were confident every time.
2. **Different eyes find different bugs.** Security, product, browser and real-database checks each found
   something the others couldn't. Five copies of the same reviewer would not have.
3. **Write the contract first, then build in parallel.** It removed the waiting in run 1, and nobody stepped on
   anyone's files.
4. **Fake databases lie politely.** Mocks passed every time. The real throwaway Postgres is what proved the
   clock changes, the reply caps and the migrations.
5. **Review the seams, not just the pieces.** Three slices each passed review alone. Only a review of all three
   together found the leak.
6. **I keep the irreversible parts.** Agents built and checked. I ran the migrations on live, merged, deployed,
   and checked the live data myself, like the count of leaked replies before 009, which was 0.
7. **Ask the thing that knows.** My own first calendar alarm failed silently that morning, and only a real test
   caught it. The same rule went into every workflow: a real database, a real browser, real data.

## What I'd change next time

- **A browser walk against a real API**, not a stub: run 2's walk used a fake backend, so the first real check of
  the panel was you.
- **Fewer, sharper findings.** Run 3's 28 findings were all true, but 23 were nits. A ranked top 5 is what you need.
- **Name the token cost up front for very long runs**, not to ration it (you said hit the limit first), but so a
  fix run doesn't get cut in half at midnight.

## Using it yourself

Say "use a workflow" and what you want. The shapes that worked:
- **Build:** contract, then parallel builders, then a real test, then two kinds of reviewer, then a fix and a second look.
- **Review:** one reviewer per lens, a skeptic behind each, then a ranked list.
- **Research:** several searchers looking different ways, then one agent writing it up.
