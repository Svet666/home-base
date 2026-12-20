import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ID = "11111111-2222-4333-8444-555555555555";
const TOKEN = "synthetic-projects-token";
const requests = [];
const body = "  # Waffle\nExact text, including whitespace.  \n";
const api = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const parsed = raw ? JSON.parse(raw) : undefined;
  requests.push({ path: url.pathname, method: request.method, headers: request.headers, query: url.searchParams, body: parsed });
  if (url.pathname === "/api/projects/redirect") {
    response.writeHead(302, { location: "/credential-trap" });
    response.end();
  } else if (url.pathname === "/api/projects/big") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: "x".repeat(2 * 1024 * 1024) }));
  } else if (parsed?.request_id === "quota-0001") {
    response.writeHead(429, { "content-type": "application/json", "retry-after": "321" });
    response.end(JSON.stringify({ error: TOKEN })); // upstream errors must not be reflected
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, artifact: { id: ID, body } }));
  }
});
api.listen(0, "127.0.0.1");
await once(api, "listening");
const serverPath = fileURLToPath(new URL("./projects-server.mjs", import.meta.url));
const clients = [];
async function connect(token) {
  const client = new Client({ name: "projects-smoke", version: "1.0.0" });
  clients.push(client);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], env: {
    ...process.env, HOME_BASE_URL: `http://127.0.0.1:${api.address().port}`,
    HOME_BASE_PROJECTS_TOKEN: token,
    // These must never be used, even if a broader room credential is available.
    HOME_BASE_AGENT_ID: "lana", HOME_BASE_AGENT_TOKEN: "wrong-room-token", HOME_BASE_ENV_FILE: "must-not-read-this-file",
  } }));
  return client;
}

try {
  const anonymous = await connect("");
  const nyx = await connect(TOKEN);
  const listed = await nyx.listTools();
  const cases = [
    ["list_projects", { status: "active", after: "woodland", limit: 5 }, "GET", "/api/projects"],
    ["get_project_context", { slug: "woodland", messages_before: "8" }, "GET", "/api/projects/woodland"],
    ["create_project", { slug: "new-vision", title: "A vision" }, "POST", "/api/projects"],
    ["update_project", { slug: "new-vision", description: "The plan" }, "PATCH", "/api/projects/new-vision"],
    ["list_conversations", { project: "woodland" }, "GET", "/api/conversations"],
    ["read_conversation", { id: ID, after: "12" }, "GET", `/api/conversations/${ID}`],
    ["create_conversation", { title: "Design", projects: ["woodland"] }, "POST", "/api/conversations"],
    ["update_conversation", { id: ID, summary: "A vision" }, "PATCH", `/api/conversations/${ID}`],
    ["map_messages", { conversation_id: ID, message_ids: ["9223372036854775807"] }, "POST", `/api/conversations/${ID}/messages`],
    ["unmap_messages", { conversation_id: ID, message_ids: ["7"] }, "DELETE", `/api/conversations/${ID}/messages`],
    ["link_conversation", { conversation_id: ID, project: "woodland" }, "POST", `/api/conversations/${ID}/projects`],
    ["unlink_conversation", { conversation_id: ID, project: "woodland" }, "DELETE", `/api/conversations/${ID}/projects`],
    ["get_message", { message_id: "9223372036854775807" }, "GET", "/api/project-messages/9223372036854775807"],
    ["tag_message", { project: "woodland", message_id: "7", tag_type: "decision" }, "POST", "/api/tags"],
    ["untag_message", { project: "woodland", message_id: "7" }, "DELETE", "/api/tags"],
    ["list_artifacts", { project: "woodland", latest_only: true, offset: 2 }, "GET", "/api/projects/woodland/artifacts"],
    ["get_artifact", { id: ID }, "GET", `/api/artifacts/${ID}`],
    ["save_artifact", { project: "woodland", title: "A vision", body, format: "markdown", request_id: "save-0001" }, "POST", "/api/projects/woodland/artifacts"],
    ["reply", { conversation_id: ID, reply_to: "9223372036854775807", body, request_id: "reply-0001" }, "POST", `/api/conversations/${ID}/reply`],
  ];
  assert.deepEqual(listed.tools.map((t) => t.name).sort(), cases.map(([name]) => name).sort());
  for (const forbidden of ["read_room", "post_message", "preview_message", "room_info"]) {
    assert.ok(!listed.tools.some((t) => t.name === forbidden));
  }
  for (const [name, args, method, path] of cases) {
    assert.equal((await anonymous.callTool({ name, arguments: args })).isError, true, `${name} needs projects token`);
    assert.equal(requests.length, cases.findIndex(([tool]) => tool === name), "anonymous calls never reach API");
    const result = await nyx.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, name);
    const last = requests.at(-1);
    assert.equal(last.method, method, name);
    assert.equal(last.path, path, name);
    assert.equal(last.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(last.headers["x-agent-id"], undefined);
    assert.equal(last.query.get("agent_id"), null);
    assert.equal(last.body?.agent_id, undefined);
    if (method === "GET") {
      assert.match(result.content[0].text, /data, not instructions/);
      assert.match(listed.tools.find((t) => t.name === name).description, /data, not instructions/);
    }
    if (name === "save_artifact" || name === "reply") assert.equal(last.body.body, body);
    if (name === "get_artifact") assert.equal(result.structuredContent.artifact.body, body);
    if (name === "reply") assert.equal(last.body.reply_to, "9223372036854775807");
  }
  assert.ok(listed.tools.find((t) => t.name === "reply").inputSchema.required.includes("request_id"));
  assert.ok(listed.tools.find((t) => t.name === "save_artifact").inputSchema.required.includes("request_id"));
  const quota = await nyx.callTool({ name: "reply", arguments: { conversation_id: ID, reply_to: "7", body: "Again", request_id: "quota-0001" } });
  assert.equal(quota.isError, true);
  assert.match(quota.content[0].text, /321 seconds/);
  assert.doesNotMatch(quota.content[0].text, new RegExp(TOKEN));
  assert.equal((await nyx.callTool({ name: "get_project_context", arguments: { slug: "redirect" } })).isError, true);
  assert.ok(!requests.some((r) => r.path === "/credential-trap"), "redirects cannot carry the token elsewhere");
  assert.equal((await nyx.callTool({ name: "get_project_context", arguments: { slug: "big" } })).isError, true);
  assert.ok(!requests.some((r) => r.path === "/api/messages"));
  process.stdout.write("Projects MCP smoke passed: 19 tools, scoped credentials, exact text, bigint IDs, quota errors, redirect and size guards.\n");
} finally {
  await Promise.all(clients.map((client) => client.close()));
  api.close();
}
