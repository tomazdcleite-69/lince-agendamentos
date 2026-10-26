import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// No network port or environment database URL is used: every SQL command targets this container.
const image = process.env.SCHEDULE_TEST_POSTGRES_IMAGE
  ?? "public.ecr.aws/supabase/postgres:17.6.1.159";
const container = `lince_release_drill_${process.pid}_${Date.now()}`;
const psqlArgs = ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1",
  "-U", "postgres", "-d", "postgres", "-Atq"];
const migrations = [
  "202610130001_schedule_configuration_foundation.sql",
  "202610130002_integrate_booking_slot_locks.sql",
  "20261014165450_schedule_configuration_admin.sql",
  "20261015144435_schedule_intelligent_rescheduling.sql",
  "202610190001_guard_admin_booking_status.sql",
];

function docker(args, input, timeout = 30000) {
  const result = spawnSync("docker", args, { encoding: "utf8", input, timeout, windowsHide: true });
  if (result.error) throw result.error;
  return result;
}

function checked(args, input, timeout) {
  const result = docker(args, input, timeout);
  if (result.status !== 0) throw new Error(`docker ${args[0]} falhou: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function sql(statement) {
  return checked(psqlArgs, `${statement}\n`);
}

function quoted(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function fingerprint(database = "postgres") {
  const query = `select md5(
    coalesce((select string_agg(row_to_json(s)::text, ',' order by id) from test_room_sessions s), '') ||
    coalesce((select string_agg(row_to_json(b)::text, ',' order by id) from bookings b), '') ||
    coalesce((select string_agg(row_to_json(c)::text, ',' order by id) from booking_candidates c), '') ||
    coalesce((select string_agg(row_to_json(h)::text, ',' order by id) from status_history h), ''))`;
  return checked(["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1",
    "-U", "postgres", "-d", database, "-Atq"], `${query};\n`);
}

async function waitFor(query, expected) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      if (sql(query) === expected) return;
    } catch {
      // The disposable image briefly restarts PostgreSQL during bootstrap.
    }
    await delay(150);
  }
  throw new Error(`Timeout aguardando ${expected}: ${query}`);
}

function holdBookingWrite(bookingId) {
  const statement = `begin; set local application_name='release_drill_lock';
    update bookings set notes='temporary lock probe' where id=${quoted(bookingId)};
    select pg_sleep(5); rollback;`;
  const child = spawn("docker", ["exec", container, "psql", "-X", "-v", "ON_ERROR_STOP=1",
    "-U", "postgres", "-d", "postgres", "-Atq", "-c", statement],
  { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const finished = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(stderr)));
  });
  return { child, finished };
}

function principalSql(sessionId, token = randomUUID()) {
  const booking = { assessment_modality: "presencial", session_id: sessionId,
    company_name: "Empresa Ficticia", contact_name: "Operador Ficticio",
    contact_email: "operador@example.test", service_company: "lince",
    public_token: token, history_note: "Ensaio local" };
  const candidate = [{ candidate_name: "Candidato Ficticio", desired_role: "Teste" }];
  return `select create_principal_booking(${quoted(JSON.stringify(booking))}::jsonb,
    ${quoted(JSON.stringify(candidate))}::jsonb)::text`;
}

function manualSql(date, time) {
  const booking = { scheduled_date: date, scheduled_time: time,
    demand: "avaliacao_psicologica", requester_email: "operador@example.test",
    company_name: "Empresa Ficticia", contact_name: "Operador Ficticio",
    contact_email: "operador@example.test", service_company: "lince",
    public_token: randomUUID() };
  const candidate = { candidate_name: "Candidato Avulso", desired_role: "Teste" };
  return `select create_manual_booking(${quoted(JSON.stringify(booking))}::jsonb,
    ${quoted(JSON.stringify(candidate))}::jsonb)::text`;
}

if (docker(["image", "inspect", image]).status !== 0) {
  throw new Error(`Imagem PostgreSQL local indisponivel: ${image}`);
}

let started = false;
try {
  checked(["run", "--pull=never", "--rm", "-d", "--name", container,
    "-e", "POSTGRES_PASSWORD=local_test_only", image]);
  started = true;
  assert.equal(checked(["inspect", "--format", "{{.Name}}", container]), `/${container}`);
  assert.equal(checked(["port", container]), "", "o banco descartavel nao pode expor portas");
  await delay(3000);
  await waitFor("select 1", "1");
  // The Supabase image may accept connections on its temporary bootstrap server first.
  await delay(3000);
  await waitFor("select 1", "1");
  console.log(`PASS: destino confirmado como contêiner local sem porta publicada (${container})`);

  const baseline = readFileSync(new URL("../schema-reference/production-public-schema-2026-10-13.sql",
    import.meta.url), "utf8");
  const homologBaseline = readFileSync(new URL("../homolog/supabase/migrations/202610120001_production_public_baseline.sql",
    import.meta.url), "utf8");
  assert.equal(baseline, homologBaseline, "baseline local deve coincidir com a referencia estrutural");
  sql(baseline);
  assert.equal(sql("select current_database()"), "postgres");
  assert.equal(sql(`select count(*) from pg_constraint where conname='unique_session_date_time'`), "1");
  assert.equal(sql(`select count(*) from information_schema.columns where table_schema='public'
    and table_name='booking_candidates' and column_name in
    ('candidate_session_id','archived_at','cancelled_at','rescheduled_at')`), "4");
  const legacyPrincipalDefinition = sql(`select md5(pg_get_functiondef(
    'public.create_principal_booking(jsonb,jsonb)'::regprocedure))`);
  console.log("PASS: estrutura-base de referencia aplicada; contratos, constraints e baseline local conferidos");

  const ids = { source: randomUUID(), individual: randomUUID(), closed: randomUUID(),
    full: randomUUID(), booking: randomUUID(), manual: randomUUID(), online: randomUUID(),
    historical: randomUUID(), candidate: randomUUID(), individualCandidate: randomUUID() };
  sql(`insert into test_room_sessions(id,session_date,start_time,capacity,status) values
    (${quoted(ids.source)},'2027-07-01','08:30',6,'aberta'),
    (${quoted(ids.individual)},'2027-07-02','13:30',3,'aberta'),
    (${quoted(ids.closed)},'2027-07-03','08:30',2,'fechada'),
    (${quoted(ids.full)},'2027-07-04','08:30',1,'aberta');
    insert into bookings(id,session_id,company_name,contact_name,contact_email,
      candidates_count,status,public_token,assessment_modality,booking_type) values
    (${quoted(ids.booking)},${quoted(ids.source)},'Empresa Ficticia','Operador Ficticio',
      'operador@example.test',6,'confirmado',${quoted(randomUUID())},'presencial','principal'),
    (${quoted(ids.historical)},${quoted(ids.closed)},'Empresa Ficticia','Operador Ficticio',
      'operador@example.test',1,'confirmado',${quoted(randomUUID())},'presencial','principal');
    update bookings set archived_at=now() where id=${quoted(ids.historical)};
    insert into booking_candidates(booking_id,candidate_session_id,candidate_name,desired_role,
      candidate_status,archived_at) values
    (${quoted(ids.booking)},${quoted(ids.source)},'Confirmado Ficticio','Teste','confirmado',null),
    (${quoted(ids.booking)},${quoted(ids.individual)},'Individual Ficticio','Teste','confirmado',null),
    (${quoted(ids.booking)},${quoted(ids.source)},'Cancelado Ficticio','Teste','cancelado',null),
    (${quoted(ids.booking)},${quoted(ids.source)},'Realizado Ficticio','Teste','realizado',null),
    (${quoted(ids.booking)},${quoted(ids.source)},'Ausente Ficticio','Teste','nao_compareceu',null),
    (${quoted(ids.booking)},${quoted(ids.source)},'Arquivado Ficticio','Teste','confirmado',now()),
    (${quoted(ids.historical)},${quoted(ids.closed)},'Historico Ficticio','Teste','realizado',now());
    insert into bookings(id,company_name,contact_name,contact_email,candidates_count,status,
      public_token,assessment_modality,booking_type,scheduled_date,scheduled_time,demand,requester_email)
    values (${quoted(ids.manual)},'Empresa Ficticia','Operador Ficticio','operador@example.test',1,
      'confirmado',${quoted(randomUUID())},'presencial','avulso','2027-07-01','08:30',
      'avaliacao_psicologica','operador@example.test'),
    (${quoted(ids.online)},'Empresa Ficticia','Operador Ficticio','operador@example.test',1,
      'confirmado',${quoted(randomUUID())},'online','principal',null,null,null,null);
    insert into booking_candidates(booking_id,candidate_name,desired_role,candidate_status)
    values (${quoted(ids.manual)},'Avulso Ficticio','Teste','confirmado'),
      (${quoted(ids.online)},'Online Ficticio','Teste','confirmado');
    insert into status_history(booking_id,new_status,changed_by,note)
      values (${quoted(ids.booking)},'confirmado','fixture','Historico ficticio');`);
  assert.equal(sql(`select occupied_spots from test_room_sessions_with_availability
    where id=${quoted(ids.source)}`), "5");
  const before = fingerprint();
  checked(["exec", container, "pg_dump", "-Fc", "-U", "postgres", "-d", "postgres",
    "--schema=public",
    "-f", "/tmp/lince-fictional-before.dump"], undefined, 30000);
  assert.equal(checked(["exec", container, "stat", "-c", "%s", "/tmp/lince-fictional-before.dump"])
    .match(/^\d+$/) !== null, true);
  console.log(`PASS: fixture ficticio e backup local anterior ao DDL (fingerprint ${before})`);

  for (const [index, migration] of migrations.entries()) {
    const statement = readFileSync(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8");
    if (index === 2) {
      const holder = holdBookingWrite(ids.booking);
      try {
        await waitFor(`select count(*) from pg_stat_activity where application_name='release_drill_lock'
          and wait_event='PgSleep'`, "1");
        const blocked = docker(psqlArgs, `set lock_timeout='700ms';\n${statement}`, 15000);
        assert.notEqual(blocked.status, 0, "indice deve aguardar escrita concorrente");
        assert.match(blocked.stderr, /lock timeout/i);
        assert.equal(sql(`select count(*) from pg_indexes where indexname='bookings_session_id_idx'`), "0");
        assert.equal(sql(`select count(*) from pg_proc where proname='admin_create_schedule_session'`), "0");
        await holder.finished;
      } finally {
        if (holder.child.exitCode === null) holder.child.kill();
      }
      console.log("PASS: escrita concorrente bloqueia indice; timeout reverte integralmente a migration 3");
    }
    const startedAt = Date.now();
    sql(statement);
    console.log(`PASS: ${migration} aplicada no contêiner descartável (${Date.now() - startedAt} ms)`);
  }
  assert.equal(fingerprint(), before, "migrations nao devem reescrever registros existentes");
  assert.equal(sql(`select md5(pg_get_functiondef(
    'public.create_principal_booking(jsonb,jsonb)'::regprocedure))`), legacyPrincipalDefinition,
  "RPC usada pela app antiga deve permanecer identica");
  assert.equal(sql(`select occupied_spots from test_room_sessions_with_availability
    where id=${quoted(ids.source)}`), "5");
  assert.equal(sql(`select candidate_status || '|' || (archived_at is not null)::text
    from booking_candidates where candidate_name='Arquivado Ficticio'`), "confirmado|true");
  console.log("PASS: registros historicos preservados e contrato da reserva antiga mantido");

  const availableCandidate = sql(`select id from booking_candidates
    where booking_id=${quoted(ids.booking)} and candidate_name='Confirmado Ficticio'`);
  const token = sql(`select public_token from bookings where id=${quoted(ids.booking)}`);
  sql(`select reschedule_public_candidate(${quoted(token)},${quoted(availableCandidate)},
    ${quoted(ids.individual)})`);
  assert.equal(sql(`select candidate_session_id from booking_candidates
    where id=${quoted(availableCandidate)}`), ids.individual);
  assert.equal(sql(`select occupied_spots from test_room_sessions_with_availability
    where id=${quoted(ids.source)}`), "4");
  assert.equal(sql(`select occupied_spots from test_room_sessions_with_availability
    where id=${quoted(ids.individual)}`), "2");
  assert.equal(sql(`select candidate_session_id from booking_candidates
    where candidate_name='Individual Ficticio'`), ids.individual);

  const created = sql(principalSql(ids.full));
  assert.match(created, /^[a-f0-9-]{36}$/i);
  const overbooked = docker(psqlArgs, `${principalSql(ids.full)};\n`);
  assert.notEqual(overbooked.status, 0);
  assert.match(overbooked.stderr, /vagas suficientes/i);
  assert.equal(sql(`select occupied_spots from test_room_sessions_with_availability
    where id=${quoted(ids.full)}`), "1");
  const closed = docker(psqlArgs, `${principalSql(ids.closed)};\n`);
  assert.notEqual(closed.status, 0);
  assert.match(closed.stderr, /nao esta aberta/i);
  const manualCreated = sql(manualSql("2027-07-06", "10:20"));
  assert.match(manualCreated, /^[a-f0-9-]{36}$/i);
  assert.equal(sql("select count(*) from test_room_sessions where session_date='2027-07-06'"), "0");
  assert.equal(sql(`select count(*) from booking_candidates where booking_id=${quoted(ids.online)}
    and candidate_session_id is null`), "1");
  assert.equal(sql(`select count(*) from booking_candidates where candidate_status in
    ('cancelado','realizado','nao_compareceu')`), "4");
  console.log("PASS: reserva antiga, avulso sem sessao, reagendamento individual, online e capacidade");

  checked(["exec", container, "createdb", "-U", "postgres", "lince_restored"]);
  const restorePsql = ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1",
    "-U", "postgres", "-d", "lince_restored", "-Atq"];
  assert.equal(checked(restorePsql, "select current_database();\n"), "lince_restored");
  assert.equal(checked(restorePsql, `select count(*) from pg_class
    where relnamespace='public'::regnamespace and relkind in ('r','p');\n`), "0");
  checked(restorePsql, "drop schema public cascade;\n");
  checked(["exec", container, "pg_restore", "-U", "postgres", "-d", "lince_restored",
    "--no-owner", "--no-acl", "/tmp/lince-fictional-before.dump"], undefined, 30000);
  assert.equal(fingerprint("lince_restored"), before,
    "restauracao ficticia deve reproduzir exatamente as quatro tabelas operacionais");
  assert.equal(checked(["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d",
    "lince_restored", "-Atq"], "select count(*) from pg_proc where proname='admin_move_schedule_session';\n"), "0",
  "restauracao anterior ao DDL nao deve conter RPCs novas");
  console.log("PASS: pg_dump/pg_restore em segundo banco isolado restaurou schema e dados ficticios");
} finally {
  if (started) checked(["stop", container], undefined, 30000);
}
