// Slice 4 (Today board) on real PostgreSQL, only on a disposable loopback test cluster.
// HOME_BASE_TEST_PG_PORT=55432 node --test tests/today.postgres.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const port = process.env.HOME_BASE_TEST_PG_PORT;
const enabled = /^\d+$/.test(port ?? "") && !["5432", "5433"].includes(port);
const database = `hb_today_${process.pid}_${Date.now()}`;
const root = fileURLToPath(new URL("../", import.meta.url));
const args = ["-X", "-w", "-h", "127.0.0.1", "-p", port ?? "0", "-U", "hb_scratch", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-tA"];
const env = { ...process.env, PGPASSWORD: "", PGTZ: "UTC" };
const run = (sql, db = database) => exec("psql", [...args, "-d", db, "-c", sql], { cwd: root, env });
const denied = (promise, code) => assert.rejects(promise, (error) => error.stderr.includes(code));
const LANA = "aaaaaaaa-0000-4000-8000-000000000001";
const PROJECT = "bbbbbbbb-0000-4000-8000-000000000001";
const insert = (title, extra = "", values = "") => run(`set role service_role; insert into public.today_items
  (project_id, owner_id, created_by_id, title${extra}) values ('${PROJECT}', '${LANA}', '${LANA}', '${title}'${values})`);

test("slice 4 today board on real PostgreSQL (disposable cluster only)", { skip: !enabled && "Set HOME_BASE_TEST_PG_PORT to a disposable nonstandard local port." }, async (t) => {
  await run(`do $$ begin
    if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
    if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
    if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
  end $$`, "postgres");
  await run(`create database ${database}`, "postgres");
  try {
    // Supabase hands service_role every right on new tables by default; the migration must take delete back.
    await run("alter default privileges in schema public grant all on tables to service_role");
    for (const file of ["schema.sql", "002_post_secret.sql", "003_message_delivery.sql", "004_message_auth_method.sql", "005_remove_posting_links.sql",
      "006_projects.sql", "007_projects_replies.sql", "008_house.sql", "009_final_review.sql", "010_today.sql"]) {
      await exec("psql", [...args, "-d", database, "-f", `supabase/${file}`], { cwd: root, env });
    }
    await run("grant usage on schema public to anon, authenticated, service_role");
    await run(`insert into public.agents (id, slug, handle, display_name, token_hash) values ('${LANA}', 'lana', 'lana', 'Lana', repeat('a', 64));
      insert into public.projects (id, slug, title, created_by) values ('${PROJECT}', 'actex', 'ACTEX', 'lana')`);

    await t.test("only the server role reaches the table, and it cannot delete", async () => {
      for (const role of ["anon", "authenticated"]) await denied(run(`set role ${role}; select * from public.today_items`), "42501");
      await denied(run("set role service_role; delete from public.today_items"), "42501");
    });
    await t.test("one open line per title, owner and project; free again once closed", async () => {
      await insert("Ask Sue");
      await denied(insert("  ask SUE"), "today_items_one_open_title");
      await run(`set role service_role; update public.today_items set status='done', closed_at=now(), closed_by_id='${LANA}'`);
      await insert("Ask Sue");
    });
    await t.test("closed fields go with the status, and a drop needs a reason", async () => {
      await denied(insert("a", ", status", ", 'done'"), "23514");
      await denied(insert("b", ", closed_at", ", now()"), "23514");
      await denied(insert("c", ", evidence", ", 'early'"), "23514");
      await denied(insert("d", ", status, closed_at, closed_by_id", `, 'dropped', now(), '${LANA}'`), "23514");
      await insert("e", ", status, closed_at, closed_by_id, evidence", `, 'dropped', now(), '${LANA}', 'why'`);
      await denied(insert("f", ", client_request_id", ", 'request-1'"), "23514");
      await denied(insert("  "), "23514");
    });
  } finally {
    await run(`drop database if exists ${database} with (force)`, "postgres");
  }
});
