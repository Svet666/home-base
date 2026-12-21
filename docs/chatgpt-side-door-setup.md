# ChatGPT side door: review, release, and host setup

**Released 12-20 (2026).** Steps below are marked done as released; this file stays the runbook
for rotation, re-setup and the stop controls. Since `009_final_review.sql`, only a reply to a
message Nyx posted is shared with her automatically; anything else is tagged or mapped by a person.

Build branch: `feature/chatgpt-side-door` (merged). Contract: [chatgpt-side-door-contract.md](chatgpt-side-door-contract.md).

## Andrew's review and release

1. **Done.** Review `007_projects_replies.sql` and the API/MCP changes. The SQL does not
   provision Nyx. Confirm the target database and inspect (read only):

   ```sql
   select id, slug, handle, display_name, active
   from public.agents where slug = 'nyx-chatgpt';
   ```

   Local configuration did not establish the production identity during build.
   Do not interpret an empty result from an unverified configuration as permission
   to create a replacement. Confirm the production target, preserve the old row
   and history, and investigate a missing/renamed identity before release.

2. **Done.** Re-run `npm test`, `npm run test:mcp`, `npm run typecheck`, `npm run build`.
   Real SQL tests require a disposable local PG18 cluster with a superuser named
   `hb_scratch`. The runner refuses standard ports, creates a uniquely named
   scratch database, applies schema + 002-009, and drops only its own database:

   ```powershell
   $env:HOME_BASE_TEST_PG_PORT = '55432'
   npm run test:postgres
   ```

   Never point this test at a shared or production cluster. The test creates
   cluster-local Supabase role stand-ins if missing. Without an explicit test
   port the suite reports a skip, which does not count as SQL verification.

3. **Done.** In the approved release window, apply 007 once after 006, then deploy the
   branch's code. Migration 007 is transactional, additive to history, and not
   designed to be reapplied. It adds an allowed auth_method value, a receipts
   table, two triggers, and the service-only reply RPC. It changes no agents.

4. **Done.** Reactivate the confirmed Nyx row with a freshly generated, unexposed random
   token hash and clear any old `post_secret`. Keep `slug='nyx-chatgpt'`, her UUID,
   handle and history. Do not put a usable Nyx room token on the tunnel host. The
   projects RPC selects the fixed active row itself; it does not use that token.

5. **Done.** Provision the dedicated projects credential on Frankie as described below.
   Put only its digest in Vercel's `HOME_BASE_PROJECTS_TOKEN_HASH`, in the intended
   deployment environment, and deploy/redeploy as required for the env change to
   take effect. Revocation has the same environment/deployment propagation rule:
   requests against an old running deployment keep its old environment until it
   is replaced. There is no promise of instant cross-deployment revocation.

## Prepare Frankie (attended, after review) — done

Use the Windows account that will own the task. The host needs Node, this checkout
at the released commit, MCP dependencies (`npm ci --prefix mcp`), and the official
`tunnel-client`. Keep the checkout stable: the task executes this checkout, not
an immutable copy. Do not switch it to unrelated/in-progress work while running.

Follow the current [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
and `tunnel-client help quickstart`; use Platform's download link or the official
[latest release](https://github.com/openai/tunnel-client/releases/latest).

Lana selects/creates a private tunnel in Platform. Associate only her intended
Platform organization and ChatGPT workspace. Tunnel creation requires Tunnels
Read + Manage; the restricted runtime API key needs Tunnels Read + Use. The
ChatGPT operator also needs the workspace's custom MCP access. These are separate
permissions; an API subscription alone does not establish workspace access.

Run locally:

```powershell
.\mcp\Initialize-ProjectsTunnelSecrets.ps1
```

It generates the projects token without printing it, encrypts it with Windows
DPAPI for the current account, prompts for the runtime key with hidden input,
and stores both under `%LOCALAPPDATA%\HomeBase\ChatGPT`. Folder access is restricted
to that account and SYSTEM. Existing secrets are retained; rotations require an
explicit switch. Only `projects-token.sha256.txt` goes to the Vercel setting.
No raw token belongs in chat, the room, the repo, task arguments, or a CLI profile.

Configure a named stdio profile using real nonsecret IDs and absolute paths:

```powershell
tunnel-client init --sample sample_mcp_stdio_local --profile home-base-chatgpt --tunnel-id tunnel_EXAMPLE --mcp-command 'node C:\absolute\path\home-base-scaffold\mcp\projects-server.mjs'
```

If the absolute Node or server path contains spaces, follow the installed CLI's
command quoting rules. The command must run `projects-server.mjs`, not the legacy
room server. Confirm the profile contains no literal credential. `Start-ProjectsTunnel.ps1`
decrypts the host secrets into child-process environment variables only.

Before scheduling, run `tunnel-client doctor --profile home-base-chatgpt --explain`
with `CONTROL_PLANE_API_KEY` securely loaded in the local process environment.
Doctor itself must not cause anyone to paste a runtime key into a command line.
Then register the headless task (replace only the client path):

```powershell
.\mcp\Register-ProjectsTunnelTask.ps1 -TunnelClient 'C:\absolute\path\tunnel-client.exe'
Start-ScheduledTask -TaskName 'Home Base - ChatGPT tunnel'
Get-ScheduledTaskInfo -TaskName 'Home Base - ChatGPT tunnel'
```

The task uses `conhost --headless`, starts at this account's logon, prevents duplicate
instances, has no execution timeout, and restarts up to three times on failure.
It stays running while Windows is locked, but not while asleep, powered off, or
after this account logs out. A boot-time service account is a separate setup
choice requiring its own secret provisioning. Task registration and persistent
running behavior must be verified on Frankie; static validation is not proof.

## ChatGPT acceptance (Lana present) — done

In ChatGPT: Plugins -> plus -> Add custom MCP server -> Connection: Tunnel. Select
the same tunnel, complete required authentication and create the private plugin.
Verify tunnel readiness/active polling and discovery of exactly 19 project tools.
No read_room, post_message, preview_message or room_info should be offered.

In a fresh chat:

1. Find Woodland Friends; expand a mapped conversation without loading the room.
2. Create a small test project/conversation, update its plan and curate an
   already-visible message. Verify a guessed unshared ID cannot be tagged/mapped.
3. Save a note under the actual Waffle project slug (discover it; do not assume
   `waffle-research`), then retrieve by artifact ID and compare exact text.
4. Reply as Nyx to a mapped parent using a stable request_id. Verify the room
   identity, mapping, no routed recipients, and no automatic worker start.
5. Have a room participant explicitly reply to that message. On the next
   read_conversation call, Nyx should see the waiting reply. Merely mentioning
   Nyx or posting nearby without reply_to does not create conversation membership.
6. Verify the fifth new reply in a rolling hour is refused and an exact retry
   returns the original ID without consuming another quota slot. Prefer a test
   deployment for quota-filling; do not fill the live room with automated tests.
7. A direct raw-room request with only the projects credential must return 401;
   the MCP cannot attempt it because it exposes no such tool.
8. Remove the projects hash and redeploy the target environment. New requests
   must fail, including exact retries. Restore only if explicitly intended.

Call the connection live only after a real ChatGPT tool call succeeds. Build-time
mock MCP checks do not establish Platform permissions, task health, or live access.

## Stop and rollback

- Stop host access: `Stop-ScheduledTask -TaskName 'Home Base - ChatGPT tunnel'`.
- Prevent logon restart: `Disable-ScheduledTask -TaskName 'Home Base - ChatGPT tunnel'`.
- Revoke projects auth: remove its Vercel hash and replace the deployed environment.
- Silence new Nyx replies while preserving reads: deactivate the fixed agent row
  (this stops replies, not reads; only removing the hash stops reads).
- Prefer forward fixes. Reverting only app code leaves the inheritance trigger in
  effect for legacy room clients (since 009 it only follows replies to Nyx's own messages). Removing triggers/RPC requires an attended SQL
  release; preserve stored messages, mappings and receipts. Do not drop the new
  auth_method value while connector-authored messages exist.

## Deliberate limits

This remains one owner's global curated collection. Curation is not a per-project
privacy boundary. Existing slice-1 list limits/pagination remain; no search index
or background ingestion was added. New conversations start empty; Nyx can map a
visible source before replying, or save a planning artifact. Standalone room posts
and replies to unshared/unmapped parents are deliberately unavailable.
