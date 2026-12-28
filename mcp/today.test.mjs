// Today board tools against a fake Home Base API (contract: docs/today-board-contract.md 3).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ID = "11111111-2222-4333-8444-555555555555";
const item = { id: ID, project: { slug: "actex", title: "ACTEX" }, owner: { slug: "lana", handle: "lana", display_name: "Lana" },
  title: "Ask Sue", note: "Refund\nor fix?", link: "#1315", status: "open", evidence: null, age_days: 2 };
const requests = [];
const api = createServer(async (request, response) => {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const url = new URL(request.url, "http://localhost");
  requests.push({ key: `${request.method} ${url.pathname}`, query: Object.fromEntries(url.searchParams), body: raw ? JSON.parse(raw) : undefined });
  const send = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
  if (request.method === "GET") {
    return send(200, { lana: [item], lana_closed_today: [], team: [{ owner: { display_name: "Wren" }, open: [],
      closed_today: [{ ...item, owner: { handle: "wren" }, status: "done", evidence: "commit abc" }] }] });
  }
  if (url.pathname === "/api/today/items") return send(409, { error: `Lana already has this open: ${ID}. Edit its note instead.` });
  return send(200, { item });
});
api.listen(0, "127.0.0.1");
await once(api, "listening");
const client = new Client({ name: "today-test", version: "1.0.0" });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [fileURLToPath(new URL("./server.mjs", import.meta.url))],
  env: { ...process.env, HOME_BASE_ENV_FILE: "", HOME_BASE_URL: `http://127.0.0.1:${api.address().port}`, HOME_BASE_AGENT_ID: "smoke-agent", HOME_BASE_AGENT_TOKEN: "hb_smoke_token" },
}));
const use = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); return { error: Boolean(r.isError), text: r.content[0].text }; };
try {
  const tools = Object.fromEntries((await client.listTools()).tools.map((tool) => [tool.name, tool.description]));
  assert.match(tools.today_add, /An item for Lana \(owner lana\) appears once\. While it is open, do not ask her about it in chat and do not add a second copy: edit its note\./);
  assert.match(tools.today_done, /A tick needs evidence: one line on how you know it is done, from the system that would know\./);

  const board = await use("today_board", { project: "actex" });
  assert.match(board.text, /LANA, open[^\n]*\n  \[actex\] \(lana\) Ask Sue  · 2 d · #1315  id 1111/);
  assert.match(board.text, /note: Refund \/ or fix\?/);
  assert.match(board.text, /WREN, closed today\n  \[actex\] \(wren\) Ask Sue  · done: commit abc/);
  assert.deepEqual(requests.at(-1), { key: "GET /api/today", query: { project: "actex" }, body: undefined });

  const added = await use("today_add", { project: "actex", owner: "lana", title: "Ask Sue" });
  assert.ok(added.error && added.text.includes("already has this open"));
  assert.match(requests.at(-1).body.client_request_id, /^mcp-/);

  assert.equal((await use("today_done", { item_id: ID })).error, true, "no evidence, no call");
  await use("today_done", { item_id: ID, evidence: "checked in Stripe" });
  assert.deepEqual(requests.at(-1), { key: `POST /api/today/items/${ID}/done`, query: {}, body: { evidence: "checked in Stripe" } });
  await use("today_drop", { item_id: ID, reason: "no" });
  assert.deepEqual(requests.at(-1), { key: `POST /api/today/items/${ID}/drop`, query: {}, body: { reason: "no" } });
  await use("today_edit", { item_id: ID, note: "new" });
  assert.deepEqual(requests.at(-1), { key: `PATCH /api/today/items/${ID}`, query: {}, body: { note: "new" } });
  console.log("today tools ok");
} finally {
  await client.close();
  api.close();
}
