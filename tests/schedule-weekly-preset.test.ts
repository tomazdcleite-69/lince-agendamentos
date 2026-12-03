import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createTestDatabase, applyMigration } from "./database-fixture.mjs";

const migrations = [
  "202610130001_schedule_configuration_foundation.sql",
  "202610130002_integrate_booking_slot_locks.sql",
  "20261014165450_schedule_configuration_admin.sql",
  "20261015144435_schedule_intelligent_rescheduling.sql",
  "202610190001_guard_admin_booking_status.sql",
  "202611240001_schedule_weekly_preset.sql",
];

async function setup() {
  const db = await createTestDatabase();
  await applyMigration(db);
  for (const migration of migrations) {
    await db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8"));
  }
  return db;
}

function dayAfter(today: string, offset: number) {
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return { date: date.toISOString().slice(0, 10), weekday: date.getUTCDay() || 7 };
}

test("weekly preset preserves manual sessions, generates once and replenishes only missing slots", async () => {
  const db = await setup();
  try {
    const today = (await db.query<{ today: string }>("select (now() at time zone 'America/Sao_Paulo')::date::text as today")).rows[0].today;
    const first = dayAfter(today, 1), second = dayAfter(today, 2), third = dayAfter(today, 3);
    const operator = randomUUID();
    await db.query("insert into test_room_sessions(session_date,start_time,capacity,status) values ($1,'08:30',9,'fechada')", [first.date]);
    const rules = [first, second].map(day => ({ weekday: day.weekday, time: "08:30", capacity: 15, status: "aberta" }));
    const saved = await db.query<{ revision: number }>(
      "select admin_save_schedule_weekly_preset($1,0,1,$2::jsonb) as revision", [operator, JSON.stringify(rules)]);
    assert.equal(saved.rows[0].revision, 1);
    const preview = (await db.query<{ preview: { today: string; toCreate: unknown[]; existing: unknown[] } }>(
      "select admin_preview_schedule_weekly_preset() as preview")).rows[0].preview;
    assert.equal(preview.toCreate.length, 1);
    assert.equal(preview.existing.length, 1);
    const generate = () => db.query<{ result: { created: number; existing: number; enabled: boolean } }>(
      "select admin_generate_schedule_weekly_preset($1,1,$2::date,true) as result", [operator, preview.today]);
    const firstRun = (await generate()).rows[0].result;
    assert.deepEqual(firstRun, { created: 1, existing: 1, enabled: true });
    assert.deepEqual((await generate()).rows[0].result, { created: 0, existing: 2, enabled: true });
    const closed = (await db.query<{ capacity: number; status: string }>(
      "select capacity,status from test_room_sessions where session_date=$1 and start_time='08:30'", [first.date])).rows[0];
    assert.deepEqual(closed, { capacity: 9, status: "fechada" });
    assert.equal((await db.query<{ n: number }>("select count(*)::int n from schedule_change_events")).rows[0].n, 1);
    await db.query("insert into schedule_weekly_preset_slots(weekday,start_time,capacity,status) values ($1,'10:00',4,'aberta')", [third.weekday]);
    const replenished = (await db.query<{ result: { created: number; existing: number } }>(
      "select schedule_private.replenish_weekly_preset() as result")).rows[0].result;
    assert.equal(replenished.created, 1);
    assert.equal((await db.query<{ n: number }>("select count(*)::int n from test_room_sessions")).rows[0].n, 3);
    await assert.rejects(db.query("select admin_save_schedule_weekly_preset($1,0,1,$2::jsonb)",
      [operator, JSON.stringify(rules)]), /Preset alterado/i);
    assert.equal((await db.query<{ revision: number }>(
      "select admin_save_schedule_weekly_preset($1,1,1,$2::jsonb) as revision",
      [operator, JSON.stringify(rules)])).rows[0].revision, 2);
    assert.equal((await db.query<{ enabled: boolean }>(
      "select enabled from schedule_weekly_preset_state")).rows[0].enabled, false);
    assert.deepEqual((await db.query<{ result: { created: number; existing: number; enabled: boolean } }>(
      "select schedule_private.replenish_weekly_preset() as result")).rows[0].result,
    { created: 0, existing: 0, enabled: false });
    assert.equal((await db.query<{ n: number }>("select count(*)::int n from test_room_sessions")).rows[0].n, 3);
    assert.equal((await db.query<{ n: number }>("select count(*)::int n from booking_candidates")).rows[0].n, 0);
  } finally { await db.close(); }
});

test("capacity conflict with legacy avulso rolls back the entire generation", async () => {
  const db = await setup();
  try {
    const today = (await db.query<{ today: string }>("select (now() at time zone 'America/Sao_Paulo')::date::text as today")).rows[0].today;
    const first = dayAfter(today, 1), second = dayAfter(today, 2), operator = randomUUID();
    const rules = [first, second].map(day => ({ weekday: day.weekday, time: "13:30", capacity: 1, status: "aberta" }));
    await db.query("select admin_save_schedule_weekly_preset($1,0,1,$2::jsonb)", [operator, JSON.stringify(rules)]);
    const booking = randomUUID();
    await db.query(`insert into bookings(id,company_name,contact_name,contact_email,candidates_count,
      public_token,assessment_modality,booking_type,scheduled_date,scheduled_time,demand,requester_email)
      values ($1,'Empresa Fictícia','Contato Fictício','ficticio@example.test',2,$2,
      'presencial','avulso',$3,'13:30','avaliacao_psicologica','ficticio@example.test')`,
    [booking, randomUUID(), second.date]);
    await db.query(`insert into booking_candidates(booking_id,candidate_name,desired_role)
      values ($1,'Candidato Fictício 1','Teste'),($1,'Candidato Fictício 2','Teste')`, [booking]);
    await assert.rejects(db.query(
      "select admin_generate_schedule_weekly_preset($1,1,$2::date,true)", [operator, today]),
    /Capacidade menor que a ocupacao/i);
    assert.equal((await db.query<{ n: number }>("select count(*)::int n from test_room_sessions")).rows[0].n, 0);
    assert.equal((await db.query<{ n: number }>("select count(*)::int n from schedule_change_events")).rows[0].n, 0);
    assert.equal((await db.query<{ enabled: boolean }>("select enabled from schedule_weekly_preset_state")).rows[0].enabled, false);
    assert.equal((await db.query<{ n: number }>("select count(*)::int n from booking_candidates")).rows[0].n, 2);
  } finally { await db.close(); }
});

test("approved eight-week preset proposes 17 slots after five manual sessions and excludes both dates", async () => {
  const db = await setup();
  try {
    const state = (await db.query<{ enabled: boolean; horizon_weeks: number }>(
      "select enabled,horizon_weeks from schedule_weekly_preset_state")).rows[0];
    assert.deepEqual(state, { enabled: false, horizon_weeks: 8 });
    const rules = (await db.query<{ weekday: number; time: string; capacity: number; status: string }>(
      "select weekday,to_char(start_time,'HH24:MI') as time,capacity,status from schedule_weekly_preset_slots order by weekday"
    )).rows;
    assert.deepEqual(rules, [
      { weekday: 1, time: "13:30", capacity: 15, status: "aberta" },
      { weekday: 3, time: "08:30", capacity: 15, status: "aberta" },
      { weekday: 4, time: "13:30", capacity: 15, status: "aberta" },
    ]);
    assert.deepEqual((await db.query<{ excluded_date: string }>(
      "select excluded_date::text from schedule_weekly_preset_exceptions order by excluded_date"
    )).rows.map(row => row.excluded_date), ["2026-12-24", "2026-12-31"]);
    await db.exec(`insert into test_room_sessions(session_date,start_time,capacity,status) values
      ('2026-11-25','08:30',15,'aberta'),('2026-11-26','13:30',15,'aberta'),
      ('2026-11-30','13:30',15,'aberta'),('2026-12-02','08:30',15,'aberta'),
      ('2026-12-03','13:30',15,'aberta')`);
    const projection = (await db.query<{ planned: number; existing: number; missing: number }>(`
      select count(*)::int as planned,
        count(s.id)::int as existing,
        count(*) filter (where s.id is null)::int as missing
      from schedule_private.weekly_preset_candidates('2026-11-24') c
      left join test_room_sessions s on s.session_date=c.session_date and s.start_time=c.start_time
    `)).rows[0];
    assert.deepEqual(projection, { planned: 22, existing: 5, missing: 17 });
    assert.equal((await db.query<{ n: number }>(`
      select count(*)::int n from schedule_private.weekly_preset_candidates('2026-11-24')
      where session_date in ('2026-12-24','2026-12-31')
    `)).rows[0].n, 0);
  } finally { await db.close(); }
});

test("preview, initial generation and daily replenishment all respect a persistent exclusion", async () => {
  const db = await setup();
  try {
    const today = (await db.query<{ today: string }>(
      "select (now() at time zone 'America/Sao_Paulo')::date::text as today")).rows[0].today;
    const excluded = dayAfter(today, 1), operator = randomUUID();
    await db.query("insert into schedule_weekly_preset_exceptions(excluded_date,reason) values ($1,'Teste fictício')", [excluded.date]);
    await db.query("select admin_save_schedule_weekly_preset($1,0,1,$2::jsonb)", [operator,
      JSON.stringify([{ weekday: excluded.weekday, time: "17:10", capacity: 15, status: "aberta" }])]);
    const preview = (await db.query<{ result: { toCreate: unknown[]; existing: unknown[] } }>(
      "select admin_preview_schedule_weekly_preset() as result")).rows[0].result;
    assert.equal(preview.toCreate.length, 0);
    assert.equal(preview.existing.length, 0);
    const generated = (await db.query<{ result: { created: number; existing: number; enabled: boolean } }>(
      "select admin_generate_schedule_weekly_preset($1,1,$2::date,true) as result",
      [operator, today])).rows[0].result;
    assert.deepEqual(generated, { created: 0, existing: 0, enabled: true });
    const replenished = (await db.query<{ result: { created: number; existing: number; enabled: boolean } }>(
      "select schedule_private.replenish_weekly_preset() as result")).rows[0].result;
    assert.deepEqual(replenished, { created: 0, existing: 0, enabled: true });
    assert.equal((await db.query<{ n: number }>("select count(*)::int n from test_room_sessions")).rows[0].n, 0);
  } finally { await db.close(); }
});

test("preset storage and RPCs are not available to anon or authenticated", async () => {
  const db = await setup();
  try {
    const rights = (await db.query<{ anon_table: boolean; user_table: boolean; exceptions_table: boolean; anon_rpc: boolean; user_rpc: boolean }>(`
      select has_table_privilege('anon','public.schedule_weekly_preset_state','select') as anon_table,
        has_table_privilege('authenticated','public.schedule_weekly_preset_slots','select') as user_table,
        has_table_privilege('authenticated','public.schedule_weekly_preset_exceptions','select') as exceptions_table,
        has_function_privilege('anon','public.admin_generate_schedule_weekly_preset(uuid,bigint,date,boolean)','execute') as anon_rpc,
        has_function_privilege('authenticated','public.admin_save_schedule_weekly_preset(uuid,bigint,integer,jsonb)','execute') as user_rpc
    `)).rows[0];
    assert.deepEqual(rights, { anon_table: false, user_table: false, exceptions_table: false,
      anon_rpc: false, user_rpc: false });
  } finally { await db.close(); }
});
