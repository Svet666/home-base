// Slice 3 (house) on real PostgreSQL, only on a disposable loopback test cluster.
// HOME_BASE_TEST_PG_PORT=55432 node --test tests/house.postgres.mjs
// Pins the time zone rules: DST instants, weekly wall clocks, missed counts, problems, presence.
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const port = process.env.HOME_BASE_TEST_PG_PORT;
const enabled = /^\d+$/.test(port ?? "") && !["5432", "5433"].includes(port);
const database = `hb_house_${process.pid}_${Date.now()}`;
const root = fileURLToPath(new URL("../", import.meta.url));
const args = ["-X", "-w", "-h", "127.0.0.1", "-p", port ?? "0", "-U", "hb_scratch", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-tA"];
const env = { ...process.env, PGPASSWORD: "", PGTZ: "UTC" };
const run = (sql, db = database) => exec("psql", [...args, "-d", db, "-c", sql], { cwd: root, env });
const query = async (sql) => (await run(sql)).stdout.trim().split(/\r?\n/).filter((line) => line && !/^(SET|UPDATE|INSERT|DELETE|TRUNCATE|ALTER)/.test(line)).at(-1);
const json = async (sql) => JSON.parse(await query(sql));
const denied = (promise, code) => assert.rejects(promise, (error) => error.stderr.includes(code));

const ANDREW = "aaaaaaaa-0000-4000-8000-000000000001";
const WREN = "aaaaaaaa-0000-4000-8000-000000000002";
const GONE = "aaaaaaaa-0000-4000-8000-000000000003";
const NY = "America/New_York";
const iso = (value) => value === null ? null : new Date(value).toISOString();

async function fixture() {
  await run(`truncate public.house_events, public.house_presence, public.messages, public.agents restart identity cascade;
    insert into public.agents (id,slug,handle,display_name,token_hash,active) values
      ('${ANDREW}','andrew-claude','andrew','Andrew',repeat('a',64),true),
      ('${WREN}','wren-actex','wren','Wren',repeat('b',64),true),
      ('${GONE}','old-bot','old','Old bot',repeat('c',64),false);`);
}

/** Insert an event as the service role; returns its id. updated_at defaults to a long-ago edit. */
async function event({ owner = ANDREW, title = "Event", start, tz = NY, allDay = false, duration = 30, weekly = false,
  until = null, wake = null, updated = "2026-01-01T00:00:00Z" }) {
  return json(`set role service_role; insert into public.house_events
    (owner_id,title,start_local,tz,all_day,duration_minutes,recurrence,repeat_until,wake_offset_minutes,created_at,updated_at)
    values ('${owner}','${title}','${start}','${tz}',${allDay},${duration},'${weekly ? "weekly" : "none"}',
      ${until ? `'${until}'` : "null"},${wake === null ? "null" : wake},'${updated}','${updated}')
    returning to_json(id)`);
}

const occurrences = (from, to, owner = null) => json(`set role service_role;
  select coalesce(json_agg(json_build_object('event_id',o.event_id,'title',e.title,'starts_at',o.starts_at,'ends_at',o.ends_at,
    'wake_at',o.wake_at,'start_local',o.start_local,'problem',o.problem) order by o.starts_at nulls first, e.title),'[]')
  from public.house_occurrences('${from}','${to}',${owner ? `'${owner}'` : "null"}) o
  left join public.house_events e on e.id = o.event_id`);

const dueRows = (owner, since, now) => json(`set role service_role;
  select coalesce(json_agg(json_build_object('event_id',d.event_id,'title',e.title,'occurrence_start',d.occurrence_start,
    'wake_at',d.wake_at,'missed',d.missed,'start_local',d.start_local,'problem',d.problem) order by e.title),'[]')
  from public.house_due('${owner}','${since}',${now === "now()" ? "now()" : `'${now}'`}) d
  left join public.house_events e on e.id = d.event_id`);

test("slice 3 house on real PostgreSQL (disposable cluster only)", { skip: !enabled && "Set HOME_BASE_TEST_PG_PORT to a disposable nonstandard local PG18 port." }, async (t) => {
  await run(`do $$ begin
    if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
    if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
    if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
  end $$`, "postgres");
  await run(`create database ${database}`, "postgres");
  try {
    for (const file of ["schema.sql", "002_post_secret.sql", "003_message_delivery.sql", "004_message_auth_method.sql",
      "005_remove_posting_links.sql", "006_projects.sql", "007_projects_replies.sql", "008_house.sql", "009_final_review.sql"]) {
      await exec("psql", [...args, "-d", database, "-f", `supabase/${file}`], { cwd: root, env });
    }
    // Supabase normally supplies these default privileges; reproduce them here.
    await run("grant usage on schema public to anon, authenticated, service_role; grant all on all tables in schema public to service_role; grant all on all sequences in schema public to service_role;");

    await t.test("anon and authenticated cannot read the tables or call the functions", async () => {
      await fixture();
      for (const role of ["anon", "authenticated"]) {
        await denied(run(`set role ${role}; select * from public.house_events`), "42501");
        await denied(run(`set role ${role}; select * from public.house_presence`), "42501");
        await denied(run(`set role ${role}; select * from public.house_occurrences(now(), now() + interval '1 day')`), "42501");
        await denied(run(`set role ${role}; select * from public.house_due('${ANDREW}', now() - interval '1 hour', now())`), "42501");
        await denied(run(`set role ${role}; select public.house_touch('${ANDREW}', 'seen')`), "42501");
        await denied(run(`set role ${role}; select * from public.house_local_day('${NY}')`), "42501");
      }
    });

    await t.test("checks reject bad rows: all-day alarm, repeat_until without weekly, unknown tz, seconds", async () => {
      await fixture();
      await denied(event({ start: "2027-01-01 00:00", allDay: true, duration: 1440, wake: 0 }), "23514");
      await denied(event({ start: "2027-01-01 09:00", until: "2027-02-01" }), "23514");
      await denied(event({ start: "2027-01-01 09:00", weekly: true, until: "2026-12-01" }), "23514");
      await denied(event({ start: "2027-01-01 09:00", tz: "Mars/Olympus" }), "PT400");
      await denied(event({ start: "2027-01-01 09:00:30" }), "23514");
      const id = await event({ start: "2027-01-01 09:00" });
      await denied(run(`update public.house_events set tz = 'Nowhere/Land' where id = '${id}'`), "PT400");
      assert.equal(await query("select count(*) from public.house_events"), "1");
    });

    await t.test("the four DST instants from the contract", async () => {
      await fixture();
      await event({ title: "a", start: "2027-03-07 10:00" });
      await event({ title: "b", start: "2027-03-14 10:00" });
      await event({ title: "c gap", start: "2027-03-14 02:30" });
      await event({ title: "d ambiguous", start: "2027-11-07 01:30" });
      const rows = Object.fromEntries((await occurrences("2027-03-01T00:00Z", "2027-04-01T00:00Z"))
        .concat(await occurrences("2027-11-01T00:00Z", "2027-11-10T00:00Z")).map((row) => [row.title, row]));
      assert.equal(iso(rows.a.starts_at), "2027-03-07T15:00:00.000Z");
      assert.equal(iso(rows.b.starts_at), "2027-03-14T14:00:00.000Z");
      assert.equal(iso(rows["c gap"].starts_at), "2027-03-14T07:30:00.000Z");     // 03:30 EDT, moved forward
      assert.equal(rows["c gap"].start_local, "2027-03-14T03:30:00");
      assert.equal(iso(rows["d ambiguous"].starts_at), "2027-11-07T06:30:00.000Z"); // standard time, the later instant
    });

    await t.test("a weekly 10:00 stays 10:00 local across both DST changes; repeat_until is inclusive", async () => {
      await fixture();
      await event({ title: "Porch", start: "2027-02-21 10:00", weekly: true, wake: 0 });
      for (const [from, to, utcHours] of [["2027-02-20T00:00Z", "2027-04-10T00:00Z", [15, 15, 15, 14, 14, 14, 14]],
        ["2027-10-20T00:00Z", "2027-12-01T00:00Z", [14, 14, 15, 15, 15, 15]]]) {
        const rows = await occurrences(from, to);
        assert.deepEqual(rows.map((row) => row.start_local.slice(11, 16)), utcHours.map(() => "10:00"));
        assert.deepEqual(rows.map((row) => new Date(row.starts_at).getUTCHours()), utcHours);
        assert.ok(rows.every((row) => row.wake_at === row.starts_at));
      }
      await fixture();
      await event({ title: "Short run", start: "2027-03-07 10:00", weekly: true, until: "2027-03-21" });
      assert.equal((await occurrences("2027-03-01T00:00Z", "2027-04-30T00:00Z")).length, 3);
    });

    await t.test("occurrences overlap the window; duration and all-day ends follow the local day", async () => {
      await fixture();
      await event({ title: "Long", start: "2027-03-13 23:00", duration: 120 });
      await event({ title: "Day", start: "2027-03-14 00:00", allDay: true, duration: 1440 });
      const rows = await occurrences("2027-03-14T04:30Z", "2027-03-14T05:00Z");
      // Long started before the window (04:00Z) and is still running; Day starts exactly at the window's end.
      assert.deepEqual(rows.map((row) => row.title), ["Long"]);
      const day = (await occurrences("2027-03-14T12:00Z", "2027-03-14T13:00Z")).find((row) => row.title === "Day");
      assert.equal(iso(day.starts_at), "2027-03-14T05:00:00.000Z");
      assert.equal(iso(day.ends_at), "2027-03-15T04:00:00.000Z"); // a 23-hour local day
      assert.equal(day.wake_at, null);
      await denied(occurrences("2027-03-14T00:00Z", "2027-05-16T00:00Z"), "PT400");
      await denied(occurrences("2027-03-14T00:00Z", "2027-03-14T00:00Z"), "PT400");
    });

    await t.test("asleep through five weekly alarms: one due row, missed 4, the latest occurrence", async () => {
      await fixture();
      const id = await event({ title: "Porch", start: "2027-03-07 10:00", weekly: true, wake: 0 });
      await event({ title: "Plan only", start: "2027-03-08 10:00", weekly: true });
      const rows = await dueRows(ANDREW, "2027-03-07T14:59:00Z", "2027-04-04T14:01:00Z");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].event_id, id);
      assert.equal(rows[0].missed, 4);
      assert.equal(iso(rows[0].occurrence_start), "2027-04-04T14:00:00.000Z");
      assert.equal(rows[0].start_local, "2027-04-04T10:00:00");
      // The window is (since, now]: an alarm exactly at since does not fire again, exactly at now does.
      assert.equal((await dueRows(ANDREW, "2027-03-07T15:00:00Z", "2027-03-14T14:00:00Z"))[0].missed, 0);
      assert.equal((await dueRows(ANDREW, "2027-03-14T14:00:00Z", "2027-03-14T14:30:00Z")).length, 0);
      await denied(dueRows(ANDREW, "2027-01-01T00:00:00Z", "2027-03-01T00:00:00Z"), "PT400");
      assert.equal((await dueRows(ANDREW, "2027-03-10T00:00:00Z", "2027-03-09T00:00:00Z")).length, 0);
    });

    await t.test("an alarm offset wakes early; an alarm that had passed before the edit never fires", async () => {
      await fixture();
      await event({ title: "Early", start: "2027-03-07 10:00", wake: 90 });
      const early = await dueRows(ANDREW, "2027-03-07T13:00:00Z", "2027-03-07T13:31:00Z");
      assert.equal(iso(early[0].wake_at), "2027-03-07T13:30:00.000Z");
      assert.equal(iso(early[0].occurrence_start), "2027-03-07T15:00:00.000Z");

      await fixture();
      const fresh = await event({ title: "Written late", start: "2026-12-01 10:00", wake: 0, updated: "2026-12-05T00:00:00Z" });
      await event({ title: "Written early", start: "2026-12-01 10:00", wake: 0, updated: "2026-11-20T00:00:00Z" });
      const rows = await dueRows(ANDREW, "2026-11-30T00:00:00Z", "2026-12-10T00:00:00Z");
      assert.deepEqual(rows.map((row) => row.title), ["Written early"]);
      // An edit through the API stamps updated_at = now(), so an old moment cannot be armed retroactively.
      await run(`update public.house_events set title = 'Edited' where title = 'Written early'`);
      assert.equal((await dueRows(ANDREW, "2026-11-30T00:00:00Z", "2026-12-10T00:00:00Z")).length, 0);
      assert.ok(fresh);
    });

    await t.test("one broken event is a problem row; the others still return", async () => {
      await fixture();
      await event({ title: "Good", start: "2027-03-07 10:00", wake: 0 });
      const bad = await event({ title: "Bad", start: "2027-03-07 11:00", wake: 0 });
      await run(`alter table public.house_events disable trigger house_events_check_tz;
        update public.house_events set tz = 'Mars/Olympus' where id = '${bad}';
        alter table public.house_events enable trigger house_events_check_tz;`);
      const rows = await occurrences("2027-03-07T00:00Z", "2027-03-08T00:00Z");
      assert.equal(rows.length, 2);
      const problem = rows.find((row) => row.problem);
      assert.equal(problem.event_id, bad);
      assert.equal(problem.starts_at, null);
      assert.match(problem.problem, /time zone/i);
      assert.equal(rows.find((row) => !row.problem).title, "Good");
      const due = await dueRows(ANDREW, "2027-03-07T14:00:00Z", "2027-03-07T17:00:00Z");
      assert.deepEqual(due.map((row) => [row.title, Boolean(row.problem)]), [["Bad", true], ["Good", false]]);
    });

    await t.test("cancelled events and inactive agents' events are invisible", async () => {
      await fixture();
      const gone = await event({ title: "Cancelled", start: "2027-03-07 10:00", wake: 0 });
      await run(`update public.house_events set cancelled_at = now() where id = '${gone}'`);
      await event({ owner: GONE, title: "Inactive", start: "2027-03-07 10:00", wake: 0 });
      await event({ owner: WREN, title: "Wren event", start: "2027-03-07 10:00", wake: 0 });
      const rows = await occurrences("2027-03-07T00:00Z", "2027-03-08T00:00Z");
      assert.deepEqual(rows.map((row) => row.title), ["Wren event"]);
      assert.deepEqual(await occurrences("2027-03-07T00:00Z", "2027-03-08T00:00Z", ANDREW), []);
      assert.deepEqual(await dueRows(ANDREW, "2027-03-07T14:00:00Z", "2027-03-07T16:00:00Z"), []);
      // Wren event alarm never shows up in Andrew's due list: an alarm wakes only its owner.
      assert.equal((await dueRows(WREN, "2027-03-07T14:00:00Z", "2027-03-07T16:00:00Z")).length, 1);
    });

    await t.test("200 active events per owner; cancelling frees a slot", async () => {
      await fixture();
      await run(`insert into public.house_events (owner_id,title,start_local)
        select '${ANDREW}', 'E'||i, timestamp '2027-01-01 09:00' + i * interval '1 hour' from generate_series(1,200) i`);
      await denied(event({ title: "One too many", start: "2027-06-01 09:00" }), "PT409");
      await run(`update public.house_events set cancelled_at = now() where title = 'E1'`);
      assert.ok(await event({ title: "Fits now", start: "2027-06-01 09:00" }));
      await denied(run(`update public.house_events set cancelled_at = null where title = 'E1'`), "PT409");
      assert.ok(await event({ owner: WREN, title: "Wren is separate", start: "2027-06-01 09:00" }));
    });

    await t.test("the cap counts only events that can still occur (009)", async () => {
      await fixture();
      // 150 finished one-offs, a weekly whose repeat_until has passed, and a cancelled one: none count.
      await run(`insert into public.house_events (owner_id,title,start_local,tz)
          select '${ANDREW}', 'Old'||i, date_trunc('minute', (now() at time zone '${NY}') - interval '30 days') + i * interval '1 minute', '${NY}'
          from generate_series(1,150) i;
        insert into public.house_events (owner_id,title,start_local,tz,recurrence,repeat_until)
          values ('${ANDREW}','Ended weekly', date_trunc('minute', (now() at time zone '${NY}') - interval '60 days'), '${NY}',
            'weekly', ((now() at time zone '${NY}') - interval '2 days')::date);`);
      // 199 upcoming one-offs plus one open weekly (started long ago, still repeating) = 200 live.
      await run(`insert into public.house_events (owner_id,title,start_local,tz)
          select '${ANDREW}', 'Next'||i, date_trunc('minute', (now() at time zone '${NY}') + interval '1 day') + i * interval '1 minute', '${NY}'
          from generate_series(1,199) i;
        insert into public.house_events (owner_id,title,start_local,tz,recurrence)
          values ('${ANDREW}','Open weekly', date_trunc('minute', (now() at time zone '${NY}') - interval '60 days'), '${NY}', 'weekly');`);
      const live = await query(`set role service_role; select count(*) from public.house_events e where public.house_event_live(e)`);
      assert.equal(live, "200");
      await denied(event({ title: "One too many", start: "2099-06-01 09:00" }), "PT409");
      // A finished event cannot be moved back into the future while the calendar is full...
      await denied(run(`update public.house_events set start_local = '2099-01-01 09:00' where title = 'Old1'`), "PT409");
      // ...nor can an ended weekly be extended.
      await denied(run(`update public.house_events set repeat_until = null where title = 'Ended weekly'`), "PT409");
      // Edits that keep a live event live never trip the cap.
      await run(`update public.house_events set start_local = start_local + interval '1 hour' where title = 'Next1'`);
      // Once the open weekly has an end date in the past, it stops counting and a slot frees up.
      await run(`update public.house_events set repeat_until = ((now() at time zone '${NY}') - interval '1 day')::date where title = 'Open weekly'`);
      assert.ok(await event({ title: "Fits now", start: "2099-06-01 09:00" }));
      await denied(event({ title: "Full again", start: "2099-06-02 09:00" }), "PT409");
      // A one-off whose start is still ahead counts; once the start has passed it does not (checked at a later instant).
      assert.equal(await query(`set role service_role; select public.house_event_live(e, now() + interval '200 years') from public.house_events e where title = 'Fits now'`), "f");
      assert.ok(await event({ owner: WREN, title: "Wren is separate", start: "2099-06-01 09:00" }));
    });

    await t.test("house_local_day gives the local day's instants, 23 hours on spring-forward day", async () => {
      const day = await json(`set role service_role; select to_json(d) from public.house_local_day('${NY}', '2027-03-14T12:00:00Z') d`);
      assert.equal(iso(day.day_start), "2027-03-14T05:00:00.000Z");
      assert.equal(iso(day.day_end), "2027-03-15T04:00:00.000Z");
      await denied(run(`set role service_role; select * from public.house_local_day('Mars/Olympus')`), "PT400");
    });

    await t.test("house_touch: seen is throttled to 5 minutes, the waker always writes", async () => {
      await fixture();
      const touch = (kind) => run(`set role service_role; select public.house_touch('${ANDREW}', '${kind}')`);
      await touch("seen");
      const first = await query(`select last_seen_at from public.house_presence where agent_id = '${ANDREW}'`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await touch("seen");
      assert.equal(await query(`select last_seen_at from public.house_presence where agent_id = '${ANDREW}'`), first);
      await run(`update public.house_presence set last_seen_at = now() - interval '6 minutes'`);
      await touch("seen");
      assert.ok(await query(`select last_seen_at > now() - interval '1 minute' from public.house_presence`) === "t");
      await touch("waker");
      const waker = await query(`select waker_seen_at from public.house_presence`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await touch("waker");
      assert.notEqual(await query(`select waker_seen_at from public.house_presence`), waker);
      await denied(touch("other"), "PT400");
      await run(`set role service_role; insert into public.house_presence (agent_id, status_text) values ('${WREN}', repeat('x', 140))`);
      await denied(run(`update public.house_presence set status_text = repeat('x', 141) where agent_id = '${WREN}'`), "23514");
    });
  } finally {
    await run(`drop database ${database} with (force)`, "postgres");
  }
});
