import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const image = process.env.SCHEDULE_TEST_POSTGRES_IMAGE
  ?? "public.ecr.aws/supabase/postgres:17.6.1.159";
const container = `lince_index_drill_${process.pid}_${Date.now()}`;
const psql = ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1",
  "-U", "postgres", "-d", "postgres", "-Atq"];
const rows = 100_000;

function docker(args, input, timeout = 120_000) {
  const result = spawnSync("docker", args, { encoding: "utf8", input, timeout,
    windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}

function checked(args, input, timeout) {
  const result = docker(args, input, timeout);
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}

function sql(statement, timeout) {
  return checked(psql, `${statement}\n`, timeout);
}

function runAsync(statement) {
  const started = performance.now();
  const child = spawn("docker", psql, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk.toString(); });
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  child.stdin.end(`${statement}\n`);
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr,
      elapsedMs: Math.round(performance.now() - started) }));
  });
  return { child, finished };
}

async function waitFor(statement, expected, attempts = 50) {
  for (let i = 0; i < attempts; i++) {
    try { if (sql(statement) === expected) return; } catch { /* bootstrap */ }
    await delay(150);
  }
  throw new Error(`Timeout aguardando ${expected}`);
}

const baseline = readFileSync(new URL("../schema-reference/production-public-schema-2026-10-13.sql",
  import.meta.url), "utf8");
const migration1 = readFileSync(new URL("../supabase/migrations/202610130001_schedule_configuration_foundation.sql",
  import.meta.url), "utf8");
const migration2 = readFileSync(new URL("../supabase/migrations/202610130002_integrate_booking_slot_locks.sql",
  import.meta.url), "utf8");
const migration3 = readFileSync(new URL("../supabase/migrations/20261014165450_schedule_configuration_admin.sql",
  import.meta.url), "utf8");

if (docker(["image", "inspect", image]).status !== 0) {
  throw new Error(`Imagem PostgreSQL local indisponivel: ${image}`);
}

let started = false;
try {
  checked(["run", "--pull=never", "--rm", "-d", "--name", container,
    "-e", "POSTGRES_PASSWORD=local_test_only", image]);
  started = true;
  assert.equal(checked(["inspect", "--format", "{{.Name}}", container]), `/${container}`);
  assert.equal(checked(["port", container]), "", "container nao pode publicar porta");
  await delay(3000);
  await waitFor("select 1", "1");
  await delay(3000);
  await waitFor("select 1", "1");
  assert.equal(sql("select current_database()"), "postgres");
  console.log(`PASS: destino PostgreSQL descartavel sem porta publicada (${container})`);

  sql(baseline);
  sql(migration1);
  sql(migration2);
  const seedStarted = performance.now();
  sql(`insert into test_room_sessions(session_date,start_time,capacity,status)
    select date '2027-01-01' + n, time '08:30', 1000, 'aberta'
    from generate_series(0,59) n;
    with sessions as (
      select id, row_number() over(order by session_date) as rn from test_room_sessions
    )
    insert into bookings(session_id,company_name,contact_name,contact_email,
      candidates_count,public_token,assessment_modality,booking_type)
    select s.id, 'Empresa Sintetica', 'Contato Sintetico', 'nao-enviar@example.test',
      1, 'synthetic-' || g::text, 'presencial', 'principal'
    from generate_series(1,${rows}) g join sessions s on s.rn = ((g-1) % 60) + 1;`, 120_000);
  const seedMs = Math.round(performance.now() - seedStarted);
  assert.equal(sql("select count(*) from bookings"), String(rows));
  const bookingsBytes = Number(sql("select pg_total_relation_size('public.bookings')"));

  const holder = runAsync(`set application_name='lince_index_holder'; begin;
    update bookings set notes='rollback_holder' where id=(select id from bookings order by id limit 1);
    select pg_sleep(6); rollback;`);
  await waitFor(`select count(*) from pg_stat_activity where application_name='lince_index_holder'
    and wait_event='PgSleep'`, "1");
  const ddl = runAsync(`set application_name='lince_index_ddl'; set lock_timeout='1500ms';
    ${migration3}`);
  await waitFor(`select count(*) from pg_stat_activity where application_name='lince_index_ddl'
    and wait_event_type='Lock'`, "1");
  const writer = runAsync(`set application_name='lince_index_writer';
    update bookings set notes='writer_after_ddl_timeout'
    where id=(select id from bookings order by id offset 1 limit 1);`);
  await delay(250);
  const blocked = sql(`select count(*) from pg_stat_activity
    where application_name='lince_index_writer' and wait_event_type='Lock'`);
  const readStarted = performance.now();
  assert.equal(sql("select count(*) from bookings"), String(rows));
  const readMs = Math.round(performance.now() - readStarted);
  const failedDdl = await ddl.finished;
  const writerResult = await writer.finished;
  const holderResult = await holder.finished;
  assert.notEqual(failedDdl.code, 0);
  assert.match(failedDdl.stderr, /lock timeout/i);
  assert.equal(writerResult.code, 0, writerResult.stderr);
  assert.equal(holderResult.code, 0, holderResult.stderr);
  assert.equal(sql("select count(*) from pg_indexes where indexname='bookings_session_id_idx'"), "0");
  assert.equal(sql("select count(*) from pg_proc where proname='admin_create_schedule_session'"), "0");
  assert.equal(sql("select count(*) from bookings where notes='rollback_holder'"), "0");
  assert.equal(sql("select count(*) from bookings where notes='writer_after_ddl_timeout'"), "1");

  const retryStarted = performance.now();
  sql("set lock_timeout='4s';\n" + migration3, 120_000);
  const retryMs = Math.round(performance.now() - retryStarted);
  assert.equal(sql("select count(*) from pg_indexes where indexname='bookings_session_id_idx'"), "1");
  assert.equal(sql("select count(*) from pg_proc where proname='admin_create_schedule_session'"), "1");
  assert.equal(sql("select count(*) from bookings"), String(rows));
  const metrics = { syntheticBookings: rows, syntheticSessions: 60, bookingsBytes,
    seedMs, failedDdlMs: failedDdl.elapsedMs, writerBlockedObserved: blocked === "1",
    writerElapsedMs: writerResult.elapsedMs, readMs, holderMs: holderResult.elapsedMs,
    retryMigrationMs: retryMs, timeoutMs: 1500 };
  console.log(`PASS: timeout, rollback integral, escrita posterior e reaplicacao (${rows} bookings)`);
  console.log(`METRICS ${JSON.stringify(metrics)}`);
} finally {
  if (started) checked(["stop", container], undefined, 30_000);
}
