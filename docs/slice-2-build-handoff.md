# Slice 2 build handoff for Andrew

2026-12-20. Branch: `feature/chatgpt-side-door`. Built locally by Claire; not pushed
or deployed. No production database/env/agent changes or persistent host task.

Lana approved two changes to the original brief: Nyx may create/update projects and
conversations and manage curation of already-visible messages; explicit replies
from existing room clients should inherit their parent's conversation membership.
See the [contract and Mermaid workflow](chatgpt-side-door-contract.md) and
[release/setup runbook](chatgpt-side-door-setup.md).

## Result

- Separate `mcp/projects-server.mjs`, 19 tools, only `HOME_BASE_PROJECTS_TOKEN`.
  Includes project/conversation updates and capped `reply`, all project discovery,
  artifact persistence and curation. No room/roster tools or agent credential/file
  fallback. Legacy `mcp/server.mjs` unchanged.
- `POST /api/conversations/[id]/reply` is projects-only, fixed Nyx identity, exact
  nonblank body <=2,000 UTF-16 code units, stable request key. Only a parent mapped
  to that specific conversation qualifies. The API keeps bigint input IDs as text.
- Migration 007 provides service-only transactional RPC, immutable-by-app retry
  receipts, rolling 4/hour and 20/day quotas across instances, conversation capacity
  enforcement and inheritance for every new linked reply. The existing delivery
  advisory lock serializes writers. SQL does not reactivate or create an identity.
- Connector posts use `auth_method=projects`, no routed recipients or automatic
  worker launch. Poller's bearer-only eligibility and existing loop cap remain.
- Untag/unmap now check projects visibility before mutation; source messages remain.
  Mapping/artifact source IDs no longer round inputs beyond Number.MAX_SAFE_INTEGER.
- Windows secret provisioning, headless launch and task-registration scripts are
  prepared. They use current-user DPAPI, restricted local host storage, process
  environment secrets, and `conhost --headless`. No task was registered.

## Verification performed

- `npm test`: 46 passing tests, including auth/revocation, project planning,
  unshared-ID denial, reply validation/error mapping, no worker start, capacity
  response translation and large-ID provenance.
- `npm run test:mcp`: both suites pass; legacy 20-tool surface unchanged, new
  19-tool surface checked for scoped auth, exact text, routes, no credential
  fallback, bigint preservation, quota guidance, redirect and response-size bounds.
- `npm run test:api`: existing HTTP integration passes.
- `npm run typecheck` and `npm run build`: pass.
- Real PostgreSQL 18: migration chain schema + 002-007 applied to an isolated
  loopback cluster, then a fresh uniquely named database for the automated suite.
  Nine scenario subtests plus their suite pass (10 reported tests): eight concurrent
  writers admit four; six simultaneous retries create one message; wrong-thread,
  tag-only, unshared and revoked parent denial; historical Nyx request-ID conflict;
  inactive identity/input validation; rolling hour/day expiration; legacy reply
  inheritance and descendants; atomic rollback at inherited capacity; anon and
  authenticated roles cannot execute RPC/read receipts. Scratch runner drops its
  database. The separate cluster is stopped after verification.
- All three PowerShell scripts parse. Secret provisioning was exercised against
  disposable test credentials: DPAPI round-trip/digest match and retention on
  repeat invocation pass. Real tunnel/task startup is not tested.
- Diff whitespace checks pass. No independent reviewer or browser/live connector
  acceptance is claimed; Andrew's review and the real ChatGPT session remain.

## Review/release attention

1. Verify the real production target and existing `nyx-chatgpt` row. Local config
   did not establish it; do not silently create a replacement. Preserve history.
2. (Superseded by 009, 12-20: inheritance follows only replies to Nyx's own messages, and a
   full conversation is skipped, not refused; only Nyx's own target returns 409.)
   Review triggers as well as RPC: every future linked room reply inherits **all**
   of its immediate parent's conversation memberships. No tags are copied or old
   replies backfilled. Any full inherited conversation rolls back the entire post
   with 409. Removing a parent mapping later does not unmap its existing descendants.
3. The credential sees the owner's entire curated collection, not individual project
   ACLs. Nyx can remove the final share on a message, losing access until re-shared.
4. Empty conversations cannot receive a standalone connector post. Nyx can save a
   planning artifact or map an already-visible source before replying. No broader
   room-post route was added.
5. Migration 007 runs once; it leaves history intact. Review/approve migration and
   deploy code before enabling the hash. Vercel env revocation requires deployment
   propagation; stop the host task or deactivate Nyx for additional stop controls.
6. Headless task is per-user at logon. It survives locking, not sleep/logout, and
   executes this checkout. Pin/keep that checkout stable before enabling the task.
7. Real acceptance is still required: Platform/workspace permissions, discovery,
   project read/create/curation, exact artifact round-trip, Nyx reply, waiting room
   reply, quota denial, raw-room 401 and deployed-hash revocation.
