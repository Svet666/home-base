// Real concurrent PostgreSQL sessions, only on a disposable loopback test cluster.
// HOME_BASE_TEST_PG_PORT=55432 node --test tests/projects-replies.postgres.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const port = process.env.HOME_BASE_TEST_PG_PORT;
const enabled = /^\d+$/.test(port ?? "") && !["5432", "5433"].includes(port);
const database = `hb_slice2_${process.pid}_${Date.now()}`;
const root = fileURLToPath(new URL("../", import.meta.url));
const args = ["-X", "-w", "-h", "127.0.0.1", "-p", port ?? "0", "-U", "hb_scratch", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-tA"];
const run = (sql, db = database) => exec("psql", [...args, "-d", db, "-c", sql], { cwd: root, env: { ...process.env, PGPASSWORD: "" } });
const query = async (sql) => (await run(sql)).stdout.trim().split(/\r?\n/).filter((line) => line && !/^(SET|UPDATE|INSERT|DELETE|TRUNCATE)/.test(line)).at(-1);
const json = async (sql) => JSON.parse(await query(sql));
const C1 = "11111111-2222-4333-8444-555555555555";
const C2 = "22222222-2222-4333-8444-555555555555";
const NYX = "aaaaaaaa-2222-4333-8444-555555555555";
const LANA = "bbbbbbbb-2222-4333-8444-555555555555";
const quote = (text) => "'" + text.replaceAll("'", "''") + "'";
const rpc = (key, body = "A reply", conversation = C1, parent = "1") => json(
  `set role service_role; select public.projects_reply('${conversation}', ${parent}, ${quote(body)}, '${key}')`);
const denied = (promise, code) => assert.rejects(promise, (error) => error.stderr.includes(code));

async function fixture() {
  await run(`truncate public.projects_reply_receipts, public.messages, public.conversations, public.projects, public.agents restart identity cascade;
    insert into public.agents (id,slug,handle,display_name,token_hash) values
      ('${NYX}','nyx-chatgpt','nyx','Nyx',repeat('a',64)), ('${LANA}','lana','lana','Lana',repeat('b',64));
    insert into public.conversations (id,title,created_by) values ('${C1}','Design','lana'), ('${C2}','Other','lana');
    insert into public.projects (slug,title,created_by) values ('woodland','Woodland','lana');
    insert into public.messages (agent_id,body,auth_method) values ('${LANA}','Shared parent','bearer'), ('${LANA}','Private parent','bearer');
    insert into public.conversation_messages (conversation_id,message_id,added_by) values ('${C1}',1,'lana');`);
}

test("slice 2 on real PostgreSQL (disposable cluster only)", { skip: !enabled && "Set HOME_BASE_TEST_PG_PORT to a disposable nonstandard local PG18 port." }, async (t) => {
  await run(`do $$ begin
    if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
    if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
    if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
  end $$`, "postgres");
  await run(`create database ${database}`, "postgres");
  try {
    for (const file of ["schema.sql", "002_post_secret.sql", "003_message_delivery.sql", "004_message_auth_method.sql", "005_remove_posting_links.sql", "006_projects.sql", "007_projects_replies.sql", "008_house.sql", "009_final_review.sql"]) {
      await exec("psql", [...args, "-d", database, "-f", `supabase/${file}`], { cwd: root });
    }
    // Supabase normally supplies these default privileges; reproduce them here.
    await run("grant usage on schema public to anon, authenticated, service_role; grant all on all tables in schema public to service_role; grant all on all sequences in schema public to service_role;");

    await t.test("eight independent connections admit exactly four replies", async () => {
      await fixture();
      const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => rpc(`parallel-${i}`)));
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 4);
      for (const result of results.filter((r) => r.status === "rejected")) assert.match(result.reason.stderr, /PT429/);
      assert.equal(await query("select count(*) from public.projects_reply_receipts"), "4");
      assert.equal(await query("select count(*) from public.conversation_messages"), "5");
      assert.equal(await query("select count(*) from public.messages where auth_method='projects' and addressing='none' and recipients='[]'::jsonb"), "4");
      const retry = await rpc(`parallel-${results.findIndex((r) => r.status === "fulfilled")}`);
      assert.equal(retry.created, false, "retries still work at quota");
    });

    await t.test("simultaneous retries create one message; changed payload conflicts", async () => {
      await fixture();
      const receipts = await Promise.all(Array.from({ length: 6 }, () => rpc("same-request", "  exact text\n@Andrew  ")));
      assert.equal(new Set(receipts.map((r) => r.id)).size, 1);
      assert.equal(receipts.filter((r) => r.created).length, 1);
      assert.equal(await query("select count(*) from public.projects_reply_receipts"), "1");
      const stored = await json("select to_json(body) from public.messages where auth_method='projects'");
      assert.equal(stored, "  exact text\n@Andrew  ");
      await denied(rpc("same-request", "Changed"), "PT409");
      await run(`insert into public.conversation_messages values ('${C2}',1,null,'lana',now())`);
      await denied(rpc("same-request", "  exact text\n@Andrew  ", C2), "PT409");
    });

    await t.test("unshared, wrong-thread, tag-only and revoked parents fail closed", async () => {
      await fixture();
      await denied(rpc("private-0001", "no", C1, "2"), "PT404");
      await denied(rpc("wrong-thread", "no", C2), "PT404");
      await run("insert into public.message_projects (project_id,message_id,added_by) select id,2,'lana' from public.projects");
      await denied(rpc("tag-only-001", "no", C1, "2"), "PT404");
      await rpc("visible-0001");
      await run(`delete from public.conversation_messages where message_id=1`);
      await denied(rpc("visible-0001"), "PT404");
      assert.equal(await query("select count(*) from public.projects_reply_receipts"), "1");
    });

    await t.test("an old Nyx room request ID cannot be adopted as a connector retry", async () => {
      await fixture();
      await run(`insert into public.messages (agent_id,body,auth_method,client_request_id)
        values ('${NYX}','Historical room post','bearer','old-room-key')`);
      await denied(rpc("old-room-key"), "PT409");
      assert.equal(await query("select count(*) from public.projects_reply_receipts"), "0");
      assert.equal(await query("select count(*) from public.messages"), "3");
    });

    await t.test("identity revocation and SQL validation reject without writes", async () => {
      await fixture();
      await run("update public.agents set active=false where slug='nyx-chatgpt'");
      await denied(rpc("inactive-001"), "PT503");
      await run("update public.agents set active=true where slug='nyx-chatgpt'");
      await denied(rpc("blank-00001", "  \t\r\n"), "PT400");
      await denied(rpc("large-00001", "x".repeat(2001)), "PT400");
      await denied(rpc("short"), "PT400");
      assert.equal(await query("select count(*) from public.projects_reply_receipts"), "0");
    });

    await t.test("rolling hour and day allowances expire using database timestamps", async () => {
      await fixture();
      for (let i = 0; i < 20; i++) {
        await rpc(`daily-request-${i}`);
        await run("update public.projects_reply_receipts set created_at=clock_timestamp()-interval '2 hours'");
      }
      await denied(rpc("daily-request-20"), "PT429");
      await run("update public.projects_reply_receipts set created_at=clock_timestamp()-interval '25 hours'");
      assert.equal((await rpc("daily-request-20")).created, true);
      assert.equal(await query("select count(*) from public.projects_reply_receipts"), "21");
    });

    await t.test("only a reply to Nyx's own message inherits; other mapped parents wait for a person", async () => {
      await fixture();
      await run(`insert into public.conversation_messages (conversation_id,message_id,added_by) values ('${C2}',1,'lana')`);
      const insert = (body, parent) => json(`set role service_role;
        insert into public.messages (agent_id,body,auth_method,reply_to) values ('${LANA}',${quote(body)},'bearer',${parent}) returning to_json(id::text)`);
      const where = (id) => query(`select coalesce(string_agg(conversation_id::text, ',' order by conversation_id),'none') from public.conversation_messages where message_id=${id}`);
      // A reply to a mapped message someone else posted is NOT shared with the side door.
      const plain = await insert("Reply to Lana", 1);
      assert.equal(await where(plain), "none");
      // Nyx's reply lands in the conversation she replied in, not in every conversation of its parent.
      const nyx = await rpc("inherit-0001");
      assert.equal(await where(nyx.id), C1);
      // A person maps Nyx's message into C2 too; a reply to Nyx inherits both.
      await run(`insert into public.conversation_messages (conversation_id,message_id,added_by) values ('${C2}',${nyx.id},'lana')`);
      const toNyx = await insert("Waiting for Nyx", nyx.id);
      assert.equal(await where(toNyx), `${C1},${C2}`);
      assert.equal(await query(`select count(*) from public.message_projects where message_id=${toNyx}`), "0");
      // Its descendants reply to non-Nyx messages, so they are not inherited.
      const grandchild = await insert("Answering the reply, not Nyx", toNyx);
      assert.equal(await where(grandchild), "none");
      // Nyx replying to her own thread again stays in the conversation she chose; the trigger adds its other homes.
      const again = await rpc("inherit-0002", "Me again", C1, nyx.id);
      assert.equal(await where(again.id), `${C1},${C2}`);
      // An unmapped private parent shares nothing.
      const privately = await insert("Private reply", 2);
      assert.equal(await where(privately), "none");
    });

    await t.test("a full conversation refuses Nyx there, and is skipped (never an error) for a reply to her", async () => {
      await fixture();
      const nyx = await rpc("full-thread-00");                        // Nyx in C1
      await run(`insert into public.conversation_messages (conversation_id,message_id,added_by) values ('${C2}',1,'lana'), ('${C2}',${nyx.id},'lana');
        insert into public.messages (agent_id,body,auth_method) select '${LANA}','Filler '||i,'bearer' from generate_series(1,498) i;
        insert into public.conversation_messages (conversation_id,message_id,added_by)
          select '${C2}',id,'lana' from public.messages where body like 'Filler%';`);
      assert.equal(await query(`select count(*) from public.conversation_messages where conversation_id='${C2}'`), "500");
      const before = Number(await query("select count(*) from public.messages"));
      await denied(rpc("full-thread-01", "Into the full one", C2), "PT409");
      assert.equal(Number(await query("select count(*) from public.messages")), before);
      assert.equal(await query("select count(*) from public.projects_reply_receipts"), "1");
      const room = await json(`set role service_role; insert into public.messages (agent_id,body,auth_method,reply_to) values ('${LANA}','Still fits the room','bearer',${nyx.id}) returning to_json(id::text)`);
      assert.equal(await query(`select string_agg(conversation_id::text, ',') from public.conversation_messages where message_id=${room}`), C1);
      assert.equal(await query(`select count(*) from public.conversation_messages where conversation_id='${C2}'`), "500");
    });

    await t.test("untrusted database roles cannot call the RPC or read receipts", async () => {
      await fixture();
      for (const role of ["anon", "authenticated"]) {
        await denied(run(`set role ${role}; select public.projects_reply('${C1}',1,'No access','denied-0001')`), "42501");
        await denied(run(`set role ${role}; select * from public.projects_reply_receipts`), "42501");
      }
      assert.equal(await query("select count(*) from public.projects_reply_receipts"), "0");
    });
  } finally {
    await run(`drop database ${database} with (force)`, "postgres");
  }
});
