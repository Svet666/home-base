#!/usr/bin/env node
// Home Base waker: asks /api/house/due which of MY promises (events with an alarm) fired since
// the last run, prints one WAKE line per due promise on stdout, and nothing else there.
// Any stdout line means "wake me". Problems go to stderr so they can never wake anyone.
// Contract: docs/house-panel-contract.md section 4.
//
//   node mcp/house-waker.mjs [--hermes] [--state <path>] [--now <ISO>]
//
// Exit 0 on success (due or not), 1 on a network/API error (state untouched, the next run
// catches up), 2 on a config error. --hermes: the last stdout line is {"wakeAgent": false} when
// nothing is due, and errors also print that line and exit 0 (the panel shows a stale waker).
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const NO_WAKE = JSON.stringify({ wakeAgent: false });

function loadEnvFile(path) {
  if (!path) return {};
  return Object.fromEntries(
    readFileSync(path, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.includes("=") && !line.startsWith("#"))
      .map((line) => {
        const split = line.indexOf("=");
        return [line.slice(0, split).trim(), line.slice(split + 1).trim().replace(/^"|"$/g, "")];
      }),
  );
}

function parseArgs(argv) {
  const options = { hermes: false, state: undefined, now: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--hermes") options.hermes = true;
    else if (arg === "--state" || arg === "--now") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
      options[arg.slice(2)] = value;
      index += 1;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.now !== undefined && (!/(Z|[+-]\d{2}:?\d{2})$/i.test(options.now) || Number.isNaN(Date.parse(options.now)))) {
    throw new Error("--now must be an ISO instant with Z or an offset.");
  }
  return options;
}

const oneLine = (value, max) => {
  const flat = String(value ?? "").replace(/\s*\r?\n\s*/g, " / ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function wakeLine(item) {
  const when = String(item.start_local ?? item.occurrence_start ?? "?").replace("T", " ");
  const note = oneLine(item.note, 300) || "(no note)";
  const missed = item.missed > 0 ? ` | missed ${item.missed}` : "";
  return `WAKE ${when} ${item.tz ?? ""} | ${oneLine(item.title, 200)} | ${note}${missed} | event ${item.event_id}`;
}

function readState(path) {
  try {
    const since = JSON.parse(readFileSync(path, "utf8"))?.since;
    if (typeof since === "string" && !Number.isNaN(Date.parse(since))) return since;
    process.stderr.write(`house-waker: state file ${path} has no valid since; starting 30 minutes back.\n`);
  } catch (caught) {
    if (caught?.code !== "ENOENT") process.stderr.write(`house-waker: could not read ${path} (${caught?.message ?? caught}); starting 30 minutes back.\n`);
  }
  return undefined;
}

function writeState(path, since) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ since })}\n`);
  renameSync(temp, path);
}

async function main() {
  let options;
  let config;
  try {
    options = parseArgs(process.argv.slice(2));
    const fileEnv = loadEnvFile(process.env.HOME_BASE_ENV_FILE);
    const setting = (name) => process.env[name] || fileEnv[name];
    config = {
      baseUrl: (setting("HOME_BASE_URL") || "https://home-base-blue.vercel.app").replace(/\/$/, ""),
      agentId: setting("HOME_BASE_AGENT_ID"),
      token: setting("HOME_BASE_AGENT_TOKEN"),
    };
    if (!config.agentId || !config.token) throw new Error("HOME_BASE_AGENT_ID and HOME_BASE_AGENT_TOKEN are required (env or HOME_BASE_ENV_FILE).");
  } catch (caught) {
    process.stderr.write(`house-waker: config error: ${caught?.message ?? caught}\n`);
    if (options?.hermes || process.argv.includes("--hermes")) {
      process.stdout.write(`${NO_WAKE}\n`);
      return 0;
    }
    return 2;
  }

  const statePath = options.state
    ?? join(homedir(), ".home-base", `waker-${config.agentId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  const nowMs = options.now ? Date.parse(options.now) : Date.now();
  const since = readState(statePath) ?? new Date(nowMs - 30 * 60000).toISOString();
  const query = new URLSearchParams({ since });
  if (options.now) query.set("now", options.now);

  const fail = (message) => {
    process.stderr.write(`house-waker: ${message}\n`);
    if (options.hermes) {
      process.stdout.write(`${NO_WAKE}\n`);
      return 0;
    }
    return 1;
  };

  let response;
  let data;
  try {
    response = await fetch(`${config.baseUrl}/api/house/due?${query}`, {
      headers: { authorization: `Bearer ${config.token}`, "x-agent-id": config.agentId },
      cache: "no-store",
      signal: AbortSignal.timeout(30000),
    });
    data = await response.json().catch(() => ({}));
  } catch (caught) {
    return fail(`Home Base unreachable: ${caught?.message ?? caught}`);
  }
  if (!response.ok) return fail(`due request failed (${response.status}): ${data?.error ?? "no error text"}`);
  if (typeof data?.now !== "string" || Number.isNaN(Date.parse(data.now)) || !Array.isArray(data.due)) {
    return fail("due response is missing now or due.");
  }

  for (const problem of data.problems ?? []) {
    process.stderr.write(`house-waker: problem with event ${problem.event_id}: ${oneLine(problem.error, 300)}\n`);
  }
  if (data.clamped) process.stderr.write(`house-waker: window clamped to 30 days (since ${data.since}).\n`);

  const lines = data.due.map(wakeLine);
  try {
    writeState(statePath, data.now);
  } catch (caught) {
    // Still wake: a missed save only means the next run may repeat these lines.
    process.stderr.write(`house-waker: could not save state ${statePath}: ${caught?.message ?? caught}\n`);
  }
  if (lines.length) process.stdout.write(`${lines.join("\n")}\n`);
  else if (options.hermes) process.stdout.write(`${NO_WAKE}\n`);
  return 0;
}

process.exitCode = await main();
