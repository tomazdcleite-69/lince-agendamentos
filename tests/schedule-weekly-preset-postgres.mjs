import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { BASE_SCHEMA } from "./database-fixture.mjs";

const image = process.env.SCHEDULE_TEST_POSTGRES_IMAGE ?? "public.ecr.aws/supabase/postgres:17.6.1.159";
const container = `lince_weekly_preset_${process.pid}_${Date.now()}`;
const psql = ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres", "-Atq"];

function docker(args, input, timeout = 30000) {
  const result = spawnSync("docker", args, { input, encoding: "utf8", timeout, windowsHide: true });
  if (result.error) throw result.error;
  return result;
}
function checked(args, input) {
  const result = docker(args, input);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}
function sql(statement) { return checked(psql, `${statement}\n`); }
function start(statement) {
  const child = spawn("docker", ["exec", container, "psql", "-X", "-v", "ON_ERROR_STOP=1",
    "-U", "postgres", "-d", "postgres", "-Atq", "-c", statement],
  { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", part => { stdout += part; });
  child.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
  const finished = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr || stdout)));
  });
  return { child, finished };
}
async function waitFor(statement, expected) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try { if (sql(statement) === expected) return; } catch { /* Bootstrapping may restart PostgreSQL. */ }
    await delay(100);
  }
  throw new Error("PostgreSQL local não atingiu o estado esperado.");
}

let started = false;
try {
  checked(["run", "--pull=never", "--rm", "--network", "none", "-d", "--name", container,
    "-e", "POSTGRES_PASSWORD=local_test_only", image]);
  started = true;
  await waitFor("select 1", "1");
  await delay(3000);
  await waitFor("select 1", "1");
  sql(BASE_SCHEMA.replace("create role anon; create role authenticated; create role service_role bypassrls;", ""));
  for (const migration of [
    "202609160001_add_booking_type_demand_requester_archive.sql",
    "202609210001_allow_unclassified_principal_bookings.sql",
    "202610130001_schedule_configuration_foundation.sql",
    "202610130002_integrate_booking_slot_locks.sql",
    "20261014165450_schedule_configuration_admin.sql",
    "20261015144435_schedule_intelligent_rescheduling.sql",
    "202610190001_guard_admin_booking_status.sql",
  ]) sql(readFileSync(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8"));
  sql("create extension if not exists pg_cron");
  sql(readFileSync(new URL("../supabase/migrations/202611240001_schedule_weekly_preset.sql", import.meta.url), "utf8"));
  assert.equal(sql("select count(*) from cron.job where jobname='lince-weekly-preset-replenish' and not active"), "1");
  assert.equal(sql("select enabled from schedule_weekly_preset_state"), "f");
  assert.equal(sql("select count(*) from schedule_weekly_preset_exceptions where excluded_date in ('2026-12-24','2026-12-31')"), "2");
  sql(`insert into test_room_sessions(session_date,start_time,capacity,status) values
    ('2026-11-25','08:30',15,'aberta'),('2026-11-26','13:30',15,'aberta'),
    ('2026-11-30','13:30',15,'aberta'),('2026-12-02','08:30',15,'aberta'),
    ('2026-12-03','13:30',15,'aberta')`);
  assert.equal(sql(`select count(*) filter (where s.id is null) from
    schedule_private.weekly_preset_candidates('2026-11-24') c
    left join test_room_sessions s on s.session_date=c.session_date and s.start_time=c.start_time`), "17");
  assert.equal(sql(`select count(*) from schedule_private.weekly_preset_candidates('2026-11-24')
    where session_date in ('2026-12-24','2026-12-31')`), "0");
  console.log("PASS: job diário registrado; preset inicialmente pausado");
  console.log("PASS: exceções persistentes e 17 sessões propostas após cinco cadastros manuais");

  const [today, date, weekday] = sql(`select (now() at time zone 'America/Sao_Paulo')::date::text,
    ((now() at time zone 'America/Sao_Paulo')::date + 1)::text,
    extract(isodow from (now() at time zone 'America/Sao_Paulo')::date + 1)::int`).split("|");
  const operator = randomUUID();
  const rule = JSON.stringify([{ weekday: Number(weekday), time: "10:20", capacity: 1, status: "aberta" }]);
  sql(`select admin_save_schedule_weekly_preset('${operator}',0,1,'${rule}'::jsonb)`);
  const hold = start(`begin; set local application_name='weekly_preset_hold';
    select admin_create_schedule_session('${randomUUID()}','${operator}',
      '${date}','10:20',1,'fechada','Sessao manual de teste');
    select pg_sleep(2); commit;`);
  try {
    await waitFor("select count(*) from pg_stat_activity where application_name='weekly_preset_hold' and wait_event='PgSleep'", "1");
    const startedAt = Date.now();
    const result = JSON.parse(sql(`select admin_generate_schedule_weekly_preset('${operator}',1,'${today}',true)`));
    assert.ok(Date.now() - startedAt >= 400, "gerador aguardou o lock do horário manual");
    await hold.finished;
    assert.equal(result.created, 0);
    assert.equal(result.existing, 1);
    assert.equal(sql(`select count(*) || '|' || min(status) || '|' || min(capacity)
      from test_room_sessions where session_date='${date}' and start_time='10:20'`), "1|fechada|1");
    assert.equal(sql(`select count(*) from schedule_change_events where new_date='${date}' and new_time='10:20'`), "1");
    console.log("PASS: criação manual concorrente bloqueia gerador; sessão fechada e histórico preservados");
  } finally { if (hold.child.exitCode === null) hold.child.kill(); }

  const nextDate = sql(`select ('${date}'::date + 7)::text`);
  sql("update schedule_weekly_preset_state set horizon_weeks=2");
  const worker = start("begin; set local application_name='weekly_worker_hold'; select schedule_private.replenish_weekly_preset(); select pg_sleep(2); commit;");
  try {
    await waitFor("select count(*) from pg_stat_activity where application_name='weekly_worker_hold' and wait_event='PgSleep'", "1");
    const startedAt = Date.now();
    const second = JSON.parse(sql("select schedule_private.replenish_weekly_preset()"));
    assert.ok(Date.now() - startedAt >= 400, "segundo worker aguardou o primeiro");
    await worker.finished;
    assert.equal(second.created, 0);
    assert.equal(sql(`select count(*) from test_room_sessions where session_date='${nextDate}' and start_time='10:20'`), "1");
    assert.equal(sql(`select count(*) from schedule_change_events where new_date='${nextDate}' and new_time='10:20'`), "1");
    console.log("PASS: dois workers concorrentes criam somente uma sessão e um evento");
  } finally { if (worker.child.exitCode === null) worker.child.kill(); }
} finally {
  if (started) checked(["stop", container]);
}
