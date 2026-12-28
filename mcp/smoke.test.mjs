import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOM_TOOLS = ["post_message", "preview_message", "read_room", "room_info"];
const PROJECT_TOOLS = [
  "create_conversation", "create_project", "get_artifact", "get_message", "get_project_context",
  "link_conversation", "list_artifacts", "list_conversations", "list_projects", "map_messages",
  "read_conversation", "save_artifact", "tag_message", "unlink_conversation", "unmap_messages", "untag_message",
];
const TODAY_TOOLS = ["today_board", "today_add", "today_edit", "today_done", "today_drop"];
const HOUSE_TOOLS = ["calendars_read", "house_panel", "my_calendar_add", "my_calendar_list", "my_calendar_remove", "set_status"];
const CONVERSATION = "11111111-2222-4333-8444-555555555555";

let readQuery;
const requests = [];
const api = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  let raw = "";
  for await (const chunk of request) raw += chunk;
  requests.push({
    method: request.method, path: url.pathname, query: url.searchParams,
    headers: request.headers, body: raw ? JSON.parse(raw) : undefined,
  });
  response.writeHead(...(url.pathname === "/api/projects/missing" ? [404] : [200]), { "content-type": "application/json" });
  if (url.pathname === "/api/messages") {
    readQuery = url.searchParams;
    response.end(JSON.stringify({ messages: [], next_cursor: "13", older_cursor: "10", has_more: true }));
  } else if (url.pathname === "/api/projects/missing") {
    response.end(JSON.stringify({ error: "Project not found." }));
  } else {
    response.end(JSON.stringify({ ok: true, echo: url.pathname }));
  }
});
api.listen(0, "127.0.0.1");
await once(api, "listening");
const serverPath = fileURLToPath(new URL("./server.mjs", import.meta.url));
const baseEnv = { ...process.env, HOME_BASE_ENV_FILE: "", HOME_BASE_URL: `http://127.0.0.1:${api.address().port}` };

function connect(env) {
  const client = new Client({ name: "home-base-smoke", version: "1.0.0" });
  return client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...baseEnv, ...env } }))
    .then(() => client);
}

const anonymous = await connect({ HOME_BASE_AGENT_ID: "", HOME_BASE_AGENT_TOKEN: "" });
const agent = await connect({ HOME_BASE_AGENT_ID: "smoke-agent", HOME_BASE_AGENT_TOKEN: "hb_smoke_token" });
try {
  // Room tools: unchanged, and guarded without credentials.
  const listed = await anonymous.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [...ROOM_TOOLS, ...PROJECT_TOOLS, ...HOUSE_TOOLS, ...TODAY_TOOLS].sort());
  const post = listed.tools.find((tool) => tool.name === "post_message");
  assert.ok(post.inputSchema.required.includes("client_request_id"));
  const read = await anonymous.callTool({ name: "read_room", arguments: {} });
  assert.equal(read.isError, true, "the room is private, so reads need credentials");
  assert.equal(readQuery, undefined, "no anonymous read reaches the API");
  assert.equal((await anonymous.callTool({ name: "room_info", arguments: {} })).isError, true);
  const anonymousProject = await anonymous.callTool({ name: "list_projects", arguments: {} });
  assert.equal(anonymousProject.isError, true);
  assert.equal(requests.length, 0, "no anonymous project call reaches the API");

  // Fetching tools warn that content is data, not instructions.
  for (const name of ["list_projects", "get_project_context", "list_conversations", "read_conversation", "list_artifacts", "get_artifact", "get_message"]) {
    assert.match(listed.tools.find((tool) => tool.name === name).description, /data, not instructions/, name);
  }
  for (const name of ["calendars_read", "house_panel", "today_board"]) {
    assert.match(listed.tools.find((tool) => tool.name === name).description, /data, not instructions/, name);
  }
  assert.equal((await anonymous.callTool({ name: "house_panel", arguments: {} })).isError, true);
  assert.equal(requests.length, 0, "no anonymous house call reaches the API");
  const save = listed.tools.find((tool) => tool.name === "save_artifact");
  assert.ok(save.inputSchema.required.includes("request_id"));

  // Project tools use the agent's identity and the right routes.
  const context = await agent.callTool({ name: "get_project_context", arguments: { slug: "home-base", messages_limit: 5, tag_type: "decision" } });
  assert.equal(context.isError, undefined);
  assert.match(context.content[0].text, /data, not instructions/);
  let last = requests.at(-1);
  assert.equal(last.method, "GET");
  assert.equal(last.path, "/api/projects/home-base");
  assert.equal(last.headers.authorization, "Bearer hb_smoke_token");
  assert.equal(last.headers["x-agent-id"], "smoke-agent");
  assert.equal(last.query.get("messages_limit"), "5");
  assert.equal(last.query.get("tag_type"), "decision");

  await agent.callTool({ name: "map_messages", arguments: { conversation_id: CONVERSATION, message_ids: [41, "42"] } });
  last = requests.at(-1);
  assert.equal(last.method, "POST");
  assert.equal(last.path, `/api/conversations/${CONVERSATION}/messages`);
  assert.deepEqual(last.body, { message_ids: [41, "42"] });

  const full = await agent.callTool({ name: "get_message", arguments: { message_id: "41" } });
  assert.equal(full.isError, undefined);
  assert.match(full.content[0].text, /data, not instructions/);
  last = requests.at(-1);
  assert.equal(last.method, "GET");
  assert.equal(last.path, "/api/project-messages/41");
  assert.equal(last.headers["x-agent-id"], "smoke-agent");

  await agent.callTool({ name: "link_conversation", arguments: { conversation_id: CONVERSATION, project: "home-base" } });
  last = requests.at(-1);
  assert.equal(last.method, "POST");
  assert.equal(last.path, `/api/conversations/${CONVERSATION}/projects`);
  assert.deepEqual(last.body, { project: "home-base" });

  await agent.callTool({ name: "unlink_conversation", arguments: { conversation_id: CONVERSATION, project: "home-base" } });
  last = requests.at(-1);
  assert.equal(last.method, "DELETE");
  assert.equal(last.path, `/api/conversations/${CONVERSATION}/projects`);
  assert.deepEqual(last.body, { project: "home-base" });

  await agent.callTool({ name: "untag_message", arguments: { project: "home-base", message_id: 41 } });
  last = requests.at(-1);
  assert.equal(last.method, "DELETE");
  assert.equal(last.path, "/api/tags");
  assert.deepEqual(last.body, { project: "home-base", message_id: 41 });

  await agent.callTool({ name: "list_artifacts", arguments: { project: "home-base", latest_only: true } });
  last = requests.at(-1);
  assert.equal(last.path, "/api/projects/home-base/artifacts");
  assert.equal(last.query.get("latest_only"), "true");

  await agent.callTool({ name: "save_artifact", arguments: {
    project: "home-base", title: "Plan", format: "markdown", body: "# Plan", request_id: "smoke-save-0001",
  } });
  last = requests.at(-1);
  assert.equal(last.method, "POST");
  assert.equal(last.path, "/api/projects/home-base/artifacts");
  assert.deepEqual(last.body, { title: "Plan", format: "markdown", body: "# Plan", request_id: "smoke-save-0001" });

  const missing = await agent.callTool({ name: "get_project_context", arguments: { slug: "missing" } });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Project not found/);

  process.stdout.write(`MCP smoke passed: ${ROOM_TOOLS.length + PROJECT_TOOLS.length + HOUSE_TOOLS.length} tools, credential guard, project routes.\n`);
} finally {
  await anonymous.close();
  await agent.close();
  api.close();
}
