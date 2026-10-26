import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { BASE_SCHEMA } from "./database-fixture.mjs";

const image = process.env.SCHEDULE_TEST_POSTGRES_IMAGE
  ?? "public.ecr.aws/supabase/postgres:17.6.1.159";
const container = `lince_schedule_pkg1_${process.pid}_${Date.now()}`;
const psqlArgs = ["exec", "-i", container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres", "-Atq"];

function docker(args, input, timeout = 30000) {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    input,
    timeout,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

function checkedDocker(args, input, timeout) {
  const result = docker(args, input, timeout);
  if (result.status !== 0) {
    throw new Error(`docker ${args[0]} falhou: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function sql(statement) {
  return checkedDocker(psqlArgs, `${statement}\n`);
}

function startTransaction(statement) {
  const child = spawn("docker", [
    "exec", container, "psql", "-X", "-v", "ON_ERROR_STOP=1",
    "-U", "postgres", "-d", "postgres", "-Atq", "-c", statement,
  ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const finished = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`Transação PostgreSQL falhou: ${stderr || stdout}`));
    });
  });
  return { child, finished };
}

async function waitFor(query, expected, label) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      if (sql(query) === expected) return;
    } catch {
      // The disposable image briefly restarts PostgreSQL after bootstrap.
    }
    await delay(100);
  }
  throw new Error(`Timeout aguardando ${label}.`);
}

async function testSlotLock(endTransaction) {
  const slot = "2026-10-14', '08:30";
  const holder = startTransaction(
    `begin; select schedule_private.lock_slot('${slot}'); select pg_sleep(5); ${endTransaction};`,
  );
  try {
    await waitFor(
      "select count(*) from pg_locks where locktype='advisory' and granted and pid <> pg_backend_pid()",
      "1",
      `lock antes de ${endTransaction}`,
    );
    const contender = docker([
      ...psqlArgs, "-c",
      `set statement_timeout='700ms'; select schedule_private.lock_slot('${slot}');`,
    ]);
    assert.notEqual(contender.status, 0, "a segunda conexão não pode executar o mesmo slot simultaneamente");
    assert.match(contender.stderr, /statement timeout/i);
    await holder.finished;
    assert.equal(sql(`select pg_try_advisory_xact_lock(hashtextextended('lince-schedule:2026-10-14:08:30:00',0))`), "t");
    console.log(`PASS: lock exclusivo, bloqueio e liberação após ${endTransaction}`);
  } finally {
    if (holder.child.exitCode === null) holder.child.kill();
  }
}

async function testCompetingWorkers() {
  const create = `with e as (
    insert into schedule_change_events(request_id,operator_user_id,operation,reason)
    values ('${randomUUID()}','${randomUUID()}','move','Teste local') returning id
  ), b as (
    insert into schedule_change_booking_impacts
      (event_id,booking_id,booking_type,assessment_modality,company_name,contact_email)
    select id,'${randomUUID()}','principal','presencial','Cliente','cliente@example.test' from e
    returning event_id,booking_id
  ) insert into schedule_notification_outbox
    (event_id,booking_id,recipient_email,company_name,old_date,old_time,new_date,new_time)
    select event_id,booking_id,'cliente@example.test','Cliente','2026-10-13','13:30',
      '2026-10-14','08:30' from b`;
  sql(create);
  const first = startTransaction(
    "begin; select id::text || '|' || lease_token::text from claim_schedule_notifications(1); select pg_sleep(5); commit;",
  );
  try {
    await waitFor(
      "select count(*) from pg_stat_activity where wait_event='PgSleep' and query like '%claim_schedule_notifications(1)%'",
      "1",
      "primeiro worker após claim",
    );
    assert.equal(sql("select count(*) from claim_schedule_notifications(1)"), "0");
    const [id, oldLease] = (await first.finished).split("|");
    assert.match(id, /^[0-9a-f-]{36}$/i);
    assert.equal(sql("select count(*) from claim_schedule_notifications(1)"), "0");
    sql(`update schedule_notification_outbox set leased_until=now()-interval '1 second' where id='${id}'`);
    const [reclaimedId, newLease] = sql("select id::text || '|' || lease_token::text from claim_schedule_notifications(1)").split("|");
    assert.equal(reclaimedId, id);
    assert.notEqual(newLease, oldLease);
    assert.equal(sql(`select finish_schedule_notification('${id}','${oldLease}','stale',null)`), "f");
    assert.equal(sql(`select finish_schedule_notification('${id}','${newLease}','provider-one',null)`), "t");
    assert.equal(sql(`select count(*) from schedule_notification_outbox where state='delivered' and attempts=2`), "1");
    console.log("PASS: dois workers, SKIP LOCKED, lease vencido e lease antigo rejeitado");
  } finally {
    if (first.child.exitCode === null) first.child.kill();
  }
}

const futureDates = Array.from({ length: 16 }, (_, index) =>
  new Date(Date.now() + (index + 10) * 86400000).toISOString().slice(0, 10));

function createSession(date, time = "08:30", capacity = 1) {
  return sql(`insert into test_room_sessions(session_date,start_time,capacity)
    values ('${date}','${time}',${capacity}) returning id`);
}

function principalSql(sessionId, token = randomUUID(), count = 1, modality = "presencial") {
  const booking = {
    assessment_modality: modality,
    session_id: sessionId,
    company_name: "Empresa",
    contact_name: "Contato",
    contact_email: "contato@example.test",
    service_company: "lince",
    public_token: token,
  };
  const candidates = Array.from({ length: count }, (_, index) => ({
    candidate_name: `Candidato ${index + 1}`,
    desired_role: "Analista",
  }));
  return `select create_principal_booking('${JSON.stringify(booking)}'::jsonb,
    '${JSON.stringify(candidates)}'::jsonb)::text`;
}

function manualSql(date, time = "08:30") {
  const booking = {
    scheduled_date: date,
    scheduled_time: time,
    demand: "avaliacao_psicologica",
    service_company: "lince",
    requester_email: "admin@example.test",
    company_name: "Empresa",
    contact_name: "Contato",
    contact_email: "contato@example.test",
    public_token: randomUUID(),
  };
  return `select create_manual_booking('${JSON.stringify(booking)}'::jsonb,
    '{"candidate_name":"Candidato","desired_role":"Analista"}'::jsonb)::text`;
}

function candidateOf(bookingId) {
  return sql(`select id from booking_candidates where booking_id='${bookingId}'`);
}

function rescheduleSql(token, candidateId, destinationId) {
  return `select reschedule_public_candidate('${token}','${candidateId}','${destinationId}')`;
}

function assertRejected(result, pattern) {
  assert.notEqual(result.status, 0, "a segunda operação deveria falhar");
  assert.match(result.stderr, pattern);
}

function assertSqlRejected(statement, pattern) {
  assertRejected(docker([...psqlArgs, "-c", statement]), pattern);
}

async function race(firstStatement, secondStatement, finish = "commit") {
  const holder = startTransaction(`begin; set local application_name='pkg2_hold';
    ${firstStatement}; select pg_sleep(2); ${finish};`);
  try {
    await waitFor(
      "select count(*) from pg_stat_activity where application_name='pkg2_hold' and wait_event='PgSleep'",
      "1", "primeira operação segurando o slot",
    );
    const started = Date.now();
    const contender = docker([...psqlArgs, "-c", secondStatement], undefined, 15000);
    assert.ok(Date.now() - started >= 400, "a segunda conexão não aguardou o lock");
    await holder.finished;
    return contender;
  } finally {
    if (holder.child.exitCode === null) holder.child.kill();
  }
}

async function testBookingRaces() {
  const publicSession = createSession(futureDates[0]);
  assertRejected(await race(principalSql(publicSession), principalSql(publicSession)), /vagas suficientes/i);
  assert.equal(sql(`select schedule_private.occupied_spots('${publicSession}')`), "1");
  assert.equal(sql(`select count(*) from bookings where session_id='${publicSession}'`), "1");
  console.log("PASS: duas reservas públicas disputam a última vaga sem inserção parcial");

  const publicManual = createSession(futureDates[1]);
  assertRejected(await race(principalSql(publicManual), manualSql(futureDates[1])), /vagas suficientes/i);
  assert.equal(sql(`select schedule_private.occupied_spots('${publicManual}')`), "1");
  assert.equal(sql(`select count(*) from bookings where scheduled_date='${futureDates[1]}' and scheduled_time='08:30'`), "0");
  console.log("PASS: reserva pública contra avulso");

  const manualSession = createSession(futureDates[2]);
  assertRejected(await race(manualSql(futureDates[2]), manualSql(futureDates[2])), /vagas suficientes/i);
  assert.equal(sql(`select schedule_private.occupied_spots('${manualSession}')`), "1");
  console.log("PASS: dois avulsos disputam a última vaga");

  const rollbackSession = createSession(futureDates[3]);
  const rollbackContender = await race(principalSql(rollbackSession), principalSql(rollbackSession), "rollback");
  assert.equal(rollbackContender.status, 0, rollbackContender.stderr);
  assert.equal(sql(`select schedule_private.occupied_spots('${rollbackSession}')`), "1");
  assert.equal(sql(`select count(*) from bookings where session_id='${rollbackSession}'`), "1");
  console.log("PASS: rollback libera slot sem booking ou candidato parcial");

  const absentDate = futureDates[4];
  const absentTime = "17:15";
  const blocked = await race(manualSql(absentDate, absentTime),
    `set statement_timeout='700ms'; select schedule_private.lock_slot('${absentDate}','${absentTime}')`);
  assertRejected(blocked, /statement timeout/i);
  assert.equal(sql(`select count(*) from test_room_sessions where session_date='${absentDate}' and start_time='${absentTime}'`), "0");
  assert.equal(sql(`select count(*) from bookings where scheduled_date='${absentDate}' and scheduled_time='${absentTime}'`), "1");
  console.log("PASS: avulso sem sessão pública bloqueia criação futura no mesmo slot");
}

async function testRescheduleRaces() {
  const sourceA = createSession(futureDates[5]);
  const sourceB = createSession(futureDates[6]);
  const target = createSession(futureDates[7]);
  const tokenA = randomUUID(), tokenB = randomUUID();
  const bookingA = sql(principalSql(sourceA, tokenA));
  const bookingB = sql(principalSql(sourceB, tokenB));
  const candidateA = candidateOf(bookingA), candidateB = candidateOf(bookingB);
  assertRejected(await race(rescheduleSql(tokenA, candidateA, target),
    rescheduleSql(tokenB, candidateB, target)), /vagas/i);
  assert.equal(sql(`select schedule_private.occupied_spots('${target}')`), "1");
  assert.equal(sql(`select candidate_session_id from booking_candidates where id='${candidateB}'`), sourceB);
  console.log("PASS: dois reagendamentos disputam a última vaga");

  const sourceC = createSession(futureDates[8]);
  const targetPublic = createSession(futureDates[9]);
  const tokenC = randomUUID();
  const bookingC = sql(principalSql(sourceC, tokenC));
  assertRejected(await race(rescheduleSql(tokenC, candidateOf(bookingC), targetPublic),
    principalSql(targetPublic)), /vagas suficientes/i);
  assert.equal(sql(`select schedule_private.occupied_spots('${targetPublic}')`), "1");
  console.log("PASS: reagendamento contra criação pública");

  const sourceD = createSession(futureDates[10]);
  const targetManual = createSession(futureDates[11]);
  const tokenD = randomUUID();
  const bookingD = sql(principalSql(sourceD, tokenD));
  assertRejected(await race(rescheduleSql(tokenD, candidateOf(bookingD), targetManual),
    manualSql(futureDates[11])), /vagas suficientes/i);
  assert.equal(sql(`select schedule_private.occupied_spots('${targetManual}')`), "1");
  console.log("PASS: reagendamento contra avulso");

  const alternate = createSession(futureDates[12]);
  assertRejected(await race(rescheduleSql(tokenB, candidateB, alternate),
    rescheduleSql(tokenB, candidateB, sourceA)), /ja foi atualizada/i);
  assert.equal(sql(`select candidate_session_id from booking_candidates where id='${candidateB}'`), alternate);
  assert.equal(sql(`select schedule_private.occupied_spots('${sourceA}')`), "0");
  console.log("PASS: mesmo candidato não pode terminar em dois destinos");

  const rollbackSource = createSession(futureDates[13]);
  const rollbackTarget = createSession(futureDates[14]);
  const tokenE = randomUUID(), tokenF = randomUUID();
  const bookingE = sql(principalSql(rollbackSource, tokenE));
  const bookingF = sql(principalSql(sourceA, tokenF));
  const candidateE = candidateOf(bookingE);
  const contender = await race(rescheduleSql(tokenE, candidateE, rollbackTarget),
    rescheduleSql(tokenF, candidateOf(bookingF), rollbackTarget), "rollback");
  assert.equal(contender.status, 0, contender.stderr);
  assert.equal(sql(`select candidate_session_id from booking_candidates where id='${candidateE}'`), rollbackSource);
  assert.equal(sql(`select schedule_private.occupied_spots('${rollbackTarget}')`), "1");
  console.log("PASS: rollback do reagendamento preserva vínculo anterior");
}

async function testFutureAdminContract() {
  const date = futureDates[15];
  const session = createSession(date);
  const close = await race(
    `select schedule_private.lock_slot('${date}','08:30');
      update test_room_sessions set status='fechada' where id='${session}'`,
    principalSql(session),
  );
  assertRejected(close, /nao esta aberta/i);
  assert.equal(sql(`select schedule_private.occupied_spots('${session}')`), "0");
  console.log("PASS: fechamento futuro com lock de slot bloqueia reserva concorrente");

  const movingDate = new Date(Date.now() + 27 * 86400000).toISOString().slice(0, 10);
  const movedDate = new Date(Date.now() + 28 * 86400000).toISOString().slice(0, 10);
  const movingSession = createSession(movingDate);
  const move = await race(
    `select schedule_private.lock_slot('${movingDate}','08:30');
      select schedule_private.lock_slot('${movedDate}','08:30');
      update test_room_sessions set session_date='${movedDate}' where id='${movingSession}'`,
    principalSql(movingSession),
  );
  assertRejected(move, /mudou durante a reserva/i);
  assert.equal(sql(`select schedule_private.occupied_spots('${movingSession}')`), "0");
  console.log("PASS: alteração futura de slot impede reserva em snapshot antigo");
}

const adminOperator = randomUUID();
const adminDates = Array.from({ length: 16 }, (_, index) =>
  new Date(Date.now() + (index + 40) * 86400000).toISOString().slice(0, 10));

function quoted(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function adminCreateSql({ requestId, date, time = "10:20", capacity = 1,
  status = "aberta", reason = "Teste administrativo" }) {
  return `select admin_create_schedule_session(${quoted(requestId)},${quoted(adminOperator)},
    ${quoted(date)},${quoted(time)},${capacity},${quoted(status)},${quoted(reason)})::text`;
}

function sessionSnapshot(id) {
  const values = sql(`select session_date::text || '|' || start_time::text || '|' ||
    capacity::text || '|' || status || '|' || occupied_spots::text || '|' ||
    linked_bookings::text || '|' || linked_candidates::text
    from schedule_admin_session_overview where id=${quoted(id)}`).split("|");
  assert.equal(values.length, 7, `snapshot da sessão ${id}`);
  return values;
}

function adminUpdateSql({ requestId, id, before, date = before[0], time = before[1],
  capacity = Number(before[2]), status = before[3], reason = "Teste administrativo" }) {
  return `select admin_update_schedule_session(${quoted(requestId)},${quoted(adminOperator)},
    ${quoted(id)},${quoted(before[0])},${quoted(before[1])},${before[2]},
    ${quoted(before[3])},${before[4]},${before[5]},${before[6]},
    ${quoted(date)},${quoted(time)},${capacity},${quoted(status)},${quoted(reason)})::text`;
}

function auditFor(requestId) {
  return sql(`select id from schedule_change_events where request_id=${quoted(requestId)}`);
}

function assertAuditCounts() {
  assert.equal(sql(`select count(*) from schedule_change_events e
    where e.operator_user_id=${quoted(adminOperator)} and
      (e.affected_bookings <> (select count(*) from schedule_change_booking_impacts b
        where b.event_id=e.id) or
       e.affected_candidates <> (select count(*) from schedule_change_candidate_impacts c
        where c.event_id=e.id))`), "0", "totais do evento devem coincidir com impactos");
}

async function testAdminCreateAndAvulsos() {
  const date = adminDates[0];
  const firstRequest = randomUUID();
  const first = adminCreateSql({ requestId: firstRequest, date, reason: "  Janela nova  " });
  const second = adminCreateSql({ requestId: randomUUID(), date });
  assertRejected(await race(first, second), /Ja existe uma sessao/i);
  const id = sql(`select id from test_room_sessions where session_date=${quoted(date)} and start_time='10:20'`);
  assert.match(id, /^[0-9a-f-]{36}$/i);
  assert.equal(sql(first), id);
  assert.equal(sql(adminCreateSql({ requestId: firstRequest, date, reason: "Janela nova" })), id);
  assertSqlRejected(adminCreateSql({ requestId: firstRequest, date, reason: "Outro motivo" }),
    /Request ID reutilizado/i);
  assert.equal(sql(`select count(*) from schedule_change_events where destination_session_id=${quoted(id)}`), "1");
  console.log("PASS: criação concorrente, idempotência e conflito por motivo");

  const manualDate = adminDates[1];
  const bookingA = sql(manualSql(manualDate, "10:20"));
  const bookingB = sql(manualSql(manualDate, "10:20"));
  const insufficient = randomUUID();
  assertSqlRejected(adminCreateSql({ requestId: insufficient, date: manualDate, capacity: 1 }),
    /Capacidade menor que a ocupacao/i);
  assert.equal(sql(`select count(*) from test_room_sessions where session_date=${quoted(manualDate)} and start_time='10:20'`), "0");
  assert.equal(auditFor(insufficient), "");
  const requestId = randomUUID();
  const session = sql(adminCreateSql({ requestId, date: manualDate, capacity: 2 }));
  const eventId = auditFor(requestId);
  assert.equal(sql(`select affected_bookings || '|' || affected_candidates from schedule_change_events where id=${quoted(eventId)}`), "2|2");
  assert.equal(sql(`select count(*) || '|' || count(distinct booking_id) from schedule_change_booking_impacts where event_id=${quoted(eventId)}`), "2|2");
  assert.equal(sql(`select count(*) || '|' || count(distinct candidate_id) from schedule_change_candidate_impacts where event_id=${quoted(eventId)}`), "2|2");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(session)})`), "2");
  assert.equal(sql(`select count(*) from bookings where id in (${quoted(bookingA)},${quoted(bookingB)}) and session_id is null`), "2");
  console.log("PASS: criação com avulsos, capacidade revalidada e impactos únicos");
}

async function testAdminMoveToAvulsos() {
  const sourceDate = adminDates[2];
  const targetDate = adminDates[3];
  const session = createSession(sourceDate, "10:20", 1);
  const bookingA = sql(manualSql(targetDate, "10:20"));
  const bookingB = sql(manualSql(targetDate, "10:20"));
  const before = sessionSnapshot(session);
  const insufficient = randomUUID();
  assertSqlRejected(adminUpdateSql({ requestId: insufficient, id: session, before,
    date: targetDate, capacity: 1 }), /Capacidade menor que a ocupacao/i);
  assert.equal(sessionSnapshot(session)[0], sourceDate);
  assert.equal(auditFor(insufficient), "");

  const requestId = randomUUID();
  const move = adminUpdateSql({ requestId, id: session, before, date: targetDate,
    capacity: 2, reason: "  Mudanca sem remanejamento  " });
  assert.equal(sql(move), session);
  const eventId = auditFor(requestId);
  assert.equal(sql(`select operation || '|' || affected_bookings || '|' || affected_candidates
    from schedule_change_events where id=${quoted(eventId)}`), "move|2|2");
  assert.equal(sql(`select count(*) || '|' || count(distinct booking_id) from schedule_change_booking_impacts where event_id=${quoted(eventId)}`), "2|2");
  assert.equal(sql(`select count(*) || '|' || count(distinct candidate_id) from schedule_change_candidate_impacts where event_id=${quoted(eventId)}`), "2|2");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(session)})`), "2");
  assert.equal(sql(`select count(*) from bookings where id in (${quoted(bookingA)},${quoted(bookingB)})
    and session_id is null and scheduled_date=${quoted(targetDate)} and scheduled_time='10:20'`), "2");
  assert.equal(sql(`select count(*) from booking_candidates where booking_id in
    (${quoted(bookingA)},${quoted(bookingB)}) and candidate_session_id is null`), "2");
  assert.equal(sql(adminUpdateSql({ requestId, id: session, before, date: targetDate,
    capacity: 2, reason: "Mudanca sem remanejamento" })), session);
  assertSqlRejected(adminUpdateSql({ requestId, id: session, before, date: targetDate,
    capacity: 2, reason: "Motivo divergente" }), /Request ID reutilizado/i);
  assertSqlRejected(adminUpdateSql({ requestId, id: session,
    before: [before[0], before[1], "3", ...before.slice(3)], date: targetDate,
    capacity: 2, reason: "Mudanca sem remanejamento" }), /Request ID reutilizado/i);
  assert.equal(sql(`select count(*) from schedule_change_events where request_id=${quoted(requestId)}`), "1");
  console.log("PASS: movimentação para avulsos, histórico correto, sem duplicação nem alteração dos clientes");

  const concurrentSource = createSession(adminDates[12], "10:20", 1);
  const concurrentRequest = randomUUID();
  const concurrentMove = adminUpdateSql({ requestId: concurrentRequest, id: concurrentSource,
    before: sessionSnapshot(concurrentSource), date: adminDates[13] });
  const concurrentResult = await race(manualSql(adminDates[13], "10:20"), concurrentMove);
  assert.equal(concurrentResult.status, 0, concurrentResult.stderr);
  assert.equal(sessionSnapshot(concurrentSource)[0], adminDates[13]);
  assert.equal(sql(`select affected_bookings || '|' || affected_candidates from schedule_change_events
    where request_id=${quoted(concurrentRequest)}`), "1|1");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(concurrentSource)})`), "1");

  const blockedSource = createSession(adminDates[14], "10:20", 1);
  sql(manualSql(adminDates[15], "10:20"));
  const blockedRequest = randomUUID();
  const blockedMove = adminUpdateSql({ requestId: blockedRequest, id: blockedSource,
    before: sessionSnapshot(blockedSource), date: adminDates[15] });
  assertRejected(await race(manualSql(adminDates[15], "10:20"), blockedMove),
    /Capacidade menor que a ocupacao/i);
  assert.equal(sessionSnapshot(blockedSource)[0], adminDates[14]);
  assert.equal(auditFor(blockedRequest), "");
  assert.equal(sql(`select count(*) from test_room_sessions where session_date=${quoted(adminDates[15])}
    and start_time='10:20'`), "0");
  console.log("PASS: avulso concorrente no destino é revalidado após lock e bloqueia capacidade insuficiente");
}

async function testAdminRaces() {
  const capacityDate = adminDates[4];
  const capacitySession = createSession(capacityDate, "10:20", 2);
  const capacityBefore = sessionSnapshot(capacitySession);
  const capacityRequest = randomUUID();
  assertRejected(await race(principalSql(capacitySession),
    adminUpdateSql({ requestId: capacityRequest, id: capacitySession,
      before: capacityBefore, capacity: 1 })), /Sessao alterada por outra operacao/i);
  assert.equal(auditFor(capacityRequest), "");
  assert.equal(sessionSnapshot(capacitySession)[2], "2");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(capacitySession)})`), "1");

  const reducedDate = adminDates[5];
  const reducedSession = createSession(reducedDate, "10:20", 2);
  sql(principalSql(reducedSession));
  const reduce = adminUpdateSql({ requestId: randomUUID(), id: reducedSession,
    before: sessionSnapshot(reducedSession), capacity: 1 });
  assertRejected(await race(reduce, principalSql(reducedSession)), /vagas suficientes/i);
  assert.equal(sessionSnapshot(reducedSession)[2], "1");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(reducedSession)})`), "1");
  console.log("PASS: capacidade e reserva concorrentes, sem overbooking ou auditoria parcial");

  const closeDate = adminDates[6];
  const closeSession = createSession(closeDate, "10:20");
  const close = adminUpdateSql({ requestId: randomUUID(), id: closeSession,
    before: sessionSnapshot(closeSession), status: "fechada" });
  assertRejected(await race(close, principalSql(closeSession)), /nao esta aberta/i);
  assert.equal(sessionSnapshot(closeSession)[3], "fechada");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(closeSession)})`), "0");

  const closeAfterDate = adminDates[7];
  const closeAfterSession = createSession(closeAfterDate, "10:20");
  const closeAfterRequest = randomUUID();
  assertRejected(await race(principalSql(closeAfterSession),
    adminUpdateSql({ requestId: closeAfterRequest, id: closeAfterSession,
      before: sessionSnapshot(closeAfterSession), status: "fechada" })),
    /Sessao alterada por outra operacao/i);
  assert.equal(auditFor(closeAfterRequest), "");
  assert.equal(sessionSnapshot(closeAfterSession)[3], "aberta");
  console.log("PASS: fechamento e reserva concorrentes preservam estado e auditoria");

  const sourceDate = adminDates[8];
  const targetDate = adminDates[9];
  const moving = createSession(sourceDate, "10:20");
  const move = adminUpdateSql({ requestId: randomUUID(), id: moving,
    before: sessionSnapshot(moving), date: targetDate });
  assertRejected(await race(move, principalSql(moving)), /mudou durante a reserva/i);
  assert.equal(sessionSnapshot(moving)[0], targetDate);
  assert.equal(sql(`select count(*) from bookings where session_id=${quoted(moving)}`), "0");

  const nextSource = adminDates[10];
  const nextTarget = adminDates[11];
  const nextMoving = createSession(nextSource, "10:20");
  const nextRequest = randomUUID();
  assertRejected(await race(principalSql(nextMoving),
    adminUpdateSql({ requestId: nextRequest, id: nextMoving,
      before: sessionSnapshot(nextMoving), date: nextTarget })),
    /Sessao alterada por outra operacao/i);
  assert.equal(sessionSnapshot(nextMoving)[0], nextSource);
  assert.equal(auditFor(nextRequest), "");
  console.log("PASS: movimentação e reserva concorrentes sem vínculos perdidos");

  const rollbackDate = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);
  const rolledBackRequest = randomUUID();
  const committedRequest = randomUUID();
  const winner = await race(adminCreateSql({ requestId: rolledBackRequest, date: rollbackDate }),
    adminCreateSql({ requestId: committedRequest, date: rollbackDate }), "rollback");
  assert.equal(winner.status, 0, winner.stderr);
  assert.equal(auditFor(rolledBackRequest), "");
  assert.match(auditFor(committedRequest), /^[0-9a-f-]{36}$/i);
  assert.equal(sql(`select count(*) from test_room_sessions where session_date=${quoted(rollbackDate)} and start_time='10:20'`), "1");
  assertAuditCounts();
  console.log("PASS: rollback integral e totais auditáveis das RPCs administrativas");
}

function movePreview(id, date, time = "12:30", capacity = 5, status = "aberta") {
  return JSON.parse(sql(`select admin_preview_schedule_move(${quoted(id)},${quoted(date)},
    ${quoted(time)},${capacity},${quoted(status)})::text`));
}

function moveSql({ requestId, id, date, fingerprint, time = "12:30", capacity = 5,
  status = "aberta", reason = "Remanejamento local" }) {
  return `select admin_move_schedule_session(${quoted(requestId)},${quoted(adminOperator)},
    ${quoted(id)},${quoted(date)},${quoted(time)},${capacity},${quoted(status)},
    ${quoted(reason)},${quoted(fingerprint)})::text`;
}

async function testIntelligentMove() {
  const sourceDate = new Date(Date.now() + 95 * 86400000).toISOString().slice(0, 10);
  const targetDate = new Date(Date.now() + 96 * 86400000).toISOString().slice(0, 10);
  const source = createSession(sourceDate, "12:30", 8);
  const principal = sql(principalSql(source, randomUUID(), 4));
  const candidates = sql(`select id from booking_candidates where booking_id=${quoted(principal)} order by id`).split("\n");
  sql(`update booking_candidates set candidate_status='realizado' where id=${quoted(candidates[1])}`);
  sql(`update booking_candidates set candidate_status='cancelado' where id=${quoted(candidates[2])}`);
  sql(`update booking_candidates set archived_at=now() where id=${quoted(candidates[3])}`);
  const manual = sql(manualSql(sourceDate, "12:30"));
  const manualHistorical = sql(manualSql(sourceDate, "12:30"));
  sql(`update booking_candidates set candidate_status='nao_compareceu'
    where booking_id=${quoted(manualHistorical)}`);
  const destinationManual = sql(manualSql(targetDate, "12:30"));
  const preview = movePreview(source, targetDate, "12:30", 3);
  assert.equal(preview.can_confirm, true);
  assert.equal(preview.eligible_candidates, 2);
  assert.equal(preview.preserved_candidates, 4);
  assert.equal(preview.affected_bookings, 3);
  assert.equal(preview.affected_manual_bookings, 1);
  assert.equal(preview.destination_occupied, 1);
  assert.equal(preview.destination_available, 0);
  assert.equal(preview.email_count, 2);
  assert.equal(sql(`select count(*) from test_room_sessions where session_date=${quoted(targetDate)} and start_time='12:30'`), "0");
  const blocked = movePreview(source, targetDate, "12:30", 2);
  assert.equal(blocked.can_confirm, false);
  assert.ok(blocked.conflicts.some(message => /Capacidade/i.test(message)));
  const blockedRequest = randomUUID();
  assertSqlRejected(moveSql({ requestId: blockedRequest, id: source, date: targetDate,
    fingerprint: blocked.fingerprint, capacity: 2 }), /conflitos impeditivos/i);
  assert.equal(auditFor(blockedRequest), "");

  const requestId = randomUUID();
  const command = moveSql({ requestId, id: source, date: targetDate,
    fingerprint: preview.fingerprint, capacity: 3, reason: "  Mudanca de sala  " });
  const destination = sql(command);
  assert.match(destination, /^[0-9a-f-]{36}$/i);
  assert.notEqual(destination, source);
  assert.equal(sql(`select session_date::text || '|' || status from test_room_sessions where id=${quoted(source)}`),
    `${sourceDate}|fechada`);
  assert.equal(sql(`select session_date::text || '|' || capacity from test_room_sessions where id=${quoted(destination)}`),
    `${targetDate}|3`);
  assert.equal(sql(`select candidate_session_id from booking_candidates where id=${quoted(candidates[0])}`), destination);
  assert.equal(sql(`select count(*) from booking_candidates where id in (${candidates.slice(1).map(quoted).join(",")})
    and candidate_session_id=${quoted(source)}`), "3");
  assert.equal(sql(`select candidate_session_id from booking_candidates where booking_id=${quoted(manual)}`), destination);
  assert.equal(sql(`select scheduled_date from bookings where id=${quoted(manual)}`), targetDate);
  assert.equal(sql(`select scheduled_date from bookings where id=${quoted(manualHistorical)}`), sourceDate);
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(destination)})`), "3");
  assert.equal(sql(`select available_spots from test_room_sessions_with_availability where id=${quoted(destination)}`), "0");
  assert.equal(sql(`select operational_date from admin_booking_report_rows where candidate_id=${quoted(candidates[0])}`), targetDate);
  assert.equal(sql(`select operational_date from admin_booking_report_rows where candidate_id=${quoted(candidates[1])}`), sourceDate);
  const eventId = auditFor(requestId);
  assert.equal(sql(`select affected_candidates || '|' || moved_candidates || '|' || preserved_candidates
    || '|' || affected_bookings || '|' || affected_manual_bookings
    from schedule_change_events where id=${quoted(eventId)}`), "6|2|4|3|1");
  assert.equal(sql(`select count(*) from schedule_notification_outbox where event_id=${quoted(eventId)}`), "2");
  assert.equal(sql(`select count(*) from schedule_internal_alerts where event_id=${quoted(eventId)}`), "1");
  assert.equal(sql(`select count(*) from schedule_change_candidate_impacts where event_id=${quoted(eventId)} and action='moved'`), "2");
  assert.equal(sql(moveSql({ requestId, id: source, date: targetDate,
    fingerprint: preview.fingerprint, capacity: 3, reason: "Mudanca de sala" })), destination);
  assertSqlRejected(moveSql({ requestId, id: source, date: targetDate,
    fingerprint: preview.fingerprint, capacity: 3, reason: "Outro motivo" }), /Request ID reutilizado/i);
  assert.equal(sql(`select count(*) from schedule_notification_outbox where event_id=${quoted(eventId)}`), "2");
  assert.equal(sql(`select scheduled_date from bookings where id=${quoted(destinationManual)}`), targetDate);
  assertAuditCounts();
  console.log("PASS: prévia sem escrita, históricos, avulsos, capacidade, auditoria, outbox e idempotência");

  const staleDate = new Date(Date.now() + 98 * 86400000).toISOString().slice(0, 10);
  const staleTarget = new Date(Date.now() + 99 * 86400000).toISOString().slice(0, 10);
  const staleSource = createSession(staleDate, "12:30", 2);
  sql(principalSql(staleSource));
  const stalePreview = movePreview(staleSource, staleTarget, "12:30", 2);
  sql(manualSql(staleTarget, "12:30"));
  const staleRequest = randomUUID();
  assertSqlRejected(moveSql({ requestId: staleRequest, id: staleSource, date: staleTarget,
    fingerprint: stalePreview.fingerprint, capacity: 2 }), /impactos mudaram/i);
  assert.equal(auditFor(staleRequest), "");
  assert.equal(sql(`select count(*) from test_room_sessions where session_date=${quoted(staleTarget)} and start_time='12:30'`), "0");
  console.log("PASS: prévia desatualizada rejeitada sem escrita parcial");
}

async function testIntelligentMoveRaces() {
  const date = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

  const source = createSession(date(120), "12:30", 1);
  sql(principalSql(source));
  const targetDate = date(121);
  const preview = movePreview(source, targetDate, "12:30", 1);
  const requestId = randomUUID();
  assertRejected(await race(moveSql({ requestId, id: source, date: targetDate,
    fingerprint: preview.fingerprint, capacity: 1 }), manualSql(targetDate, "12:30")), /vagas suficientes/i);
  const destination = sql(`select destination_session_id from schedule_change_events where request_id=${quoted(requestId)}`);
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(destination)})`), "1");
  assert.equal(sql(`select count(*) from schedule_notification_outbox where event_id=${quoted(auditFor(requestId))}`), "1");
  console.log("PASS: remanejamento disputa capacidade com avulso no destino");

  const sourcePublic = createSession(date(122), "12:30", 2);
  sql(principalSql(sourcePublic));
  const publicPreview = movePreview(sourcePublic, date(123), "12:30", 2);
  const publicRequest = randomUUID();
  assertRejected(await race(principalSql(sourcePublic), moveSql({ requestId: publicRequest,
    id: sourcePublic, date: date(123), fingerprint: publicPreview.fingerprint, capacity: 2 })), /impactos mudaram/i);
  assert.equal(auditFor(publicRequest), "");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(sourcePublic)})`), "2");
  console.log("PASS: reserva pública concorrente invalida prévia e não produz auditoria parcial");

  const sourceManual = createSession(date(124), "12:30", 2);
  sql(principalSql(sourceManual));
  const manualPreview = movePreview(sourceManual, date(125), "12:30", 2);
  const manualRequest = randomUUID();
  assertRejected(await race(manualSql(date(125), "12:30"), moveSql({ requestId: manualRequest,
    id: sourceManual, date: date(125), fingerprint: manualPreview.fingerprint, capacity: 2 })), /impactos mudaram/i);
  assert.equal(auditFor(manualRequest), "");
  console.log("PASS: avulso concorrente no destino invalida prévia");

  const rescheduleSource = createSession(date(126), "12:30", 2);
  const otherSource = createSession(date(127), "12:30", 1);
  sql(principalSql(rescheduleSource));
  const token = randomUUID();
  const otherBooking = sql(principalSql(otherSource, token));
  const reschedulePreview = movePreview(rescheduleSource, date(128), "12:30", 2);
  const rescheduleRequest = randomUUID();
  assertRejected(await race(rescheduleSql(token, candidateOf(otherBooking), rescheduleSource),
    moveSql({ requestId: rescheduleRequest, id: rescheduleSource, date: date(128),
      fingerprint: reschedulePreview.fingerprint, capacity: 2 })), /impactos mudaram/i);
  assert.equal(auditFor(rescheduleRequest), "");
  console.log("PASS: reagendamento individual concorrente invalida prévia");

  const rollbackSource = createSession(date(129), "12:30", 1);
  sql(principalSql(rollbackSource));
  const rollbackPreview = movePreview(rollbackSource, date(130), "12:30", 1);
  const rollbackRequest = randomUUID();
  const contender = await race(moveSql({ requestId: rollbackRequest, id: rollbackSource,
    date: date(130), fingerprint: rollbackPreview.fingerprint, capacity: 1 }),
  manualSql(date(130), "12:30"), "rollback");
  assert.equal(contender.status, 0, contender.stderr);
  assert.equal(auditFor(rollbackRequest), "");
  assert.equal(sql(`select status from test_room_sessions where id=${quoted(rollbackSource)}`), "aberta");
  assert.equal(sql(`select count(*) from test_room_sessions where session_date=${quoted(date(130))} and start_time='12:30'`), "0");
  console.log("PASS: rollback integral do remanejamento libera o slot sem evento, alerta ou e-mail");
}

async function testIntelligentMoveAdminRaces() {
  const date = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const source = createSession(date(132), "12:30", 2);
  sql(principalSql(source));
  const targetDate = date(133);
  const preview = movePreview(source, targetDate, "12:30", 2);
  const firstRequest = randomUUID(), secondRequest = randomUUID();
  assertRejected(await race(moveSql({ requestId: firstRequest, id: source, date: targetDate,
    fingerprint: preview.fingerprint, capacity: 2 }),
  moveSql({ requestId: secondRequest, id: source, date: targetDate,
    fingerprint: preview.fingerprint, capacity: 2 })), /Sessao alterada|impactos mudaram/i);
  assert.equal(auditFor(secondRequest), "");
  assert.equal(sql(`select count(*) from schedule_change_events where source_session_id=${quoted(source)} and operation='move'`), "1");

  const sourceA = createSession(date(134), "12:30", 1);
  const sourceB = createSession(date(135), "12:30", 1);
  sql(principalSql(sourceA)); sql(principalSql(sourceB));
  const sharedTarget = date(136);
  const previewA = movePreview(sourceA, sharedTarget, "12:30", 1);
  const previewB = movePreview(sourceB, sharedTarget, "12:30", 1);
  const requestA = randomUUID(), requestB = randomUUID();
  assertRejected(await race(moveSql({ requestId: requestA, id: sourceA, date: sharedTarget,
    fingerprint: previewA.fingerprint, capacity: 1 }),
  moveSql({ requestId: requestB, id: sourceB, date: sharedTarget,
    fingerprint: previewB.fingerprint, capacity: 1 })), /impactos mudaram/i);
  assert.equal(auditFor(requestB), "");
  assert.equal(sql(`select count(*) from test_room_sessions where session_date=${quoted(sharedTarget)} and start_time='12:30'`), "1");
  assertAuditCounts();
  console.log("PASS: dois administradores na mesma origem ou destino, com resultado único");

  const closeSource = createSession(date(137), "12:30", 2);
  sql(principalSql(closeSource));
  const closePreview = movePreview(closeSource, date(138), "12:30", 2);
  const closeRequest = randomUUID();
  const closing = adminUpdateSql({ requestId: randomUUID(), id: closeSource,
    before: sessionSnapshot(closeSource), status: "fechada" });
  assertRejected(await race(closing, moveSql({ requestId: closeRequest, id: closeSource,
    date: date(138), fingerprint: closePreview.fingerprint, capacity: 2 })), /impactos mudaram/i);
  assert.equal(auditFor(closeRequest), "");

  const capacitySource = createSession(date(139), "12:30", 2);
  sql(principalSql(capacitySource));
  const capacityPreview = movePreview(capacitySource, date(140), "12:30", 2);
  const capacityRequest = randomUUID();
  const resizing = adminUpdateSql({ requestId: randomUUID(), id: capacitySource,
    before: sessionSnapshot(capacitySource), capacity: 3 });
  assertRejected(await race(resizing, moveSql({ requestId: capacityRequest, id: capacitySource,
    date: date(140), fingerprint: capacityPreview.fingerprint, capacity: 2 })), /impactos mudaram/i);
  assert.equal(auditFor(capacityRequest), "");
  console.log("PASS: fechamento e capacidade concorrentes invalidam a prévia de remanejamento");
}

async function testIntelligentMoveFailuresAndHistory() {
  const date = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const empty = createSession(date(142), "12:30", 1);
  const emptyPreview = movePreview(empty, date(143), "12:30", 1);
  assert.equal(emptyPreview.eligible_candidates, 0);
  const emptyRequest = randomUUID();
  sql(moveSql({ requestId: emptyRequest, id: empty, date: date(143),
    fingerprint: emptyPreview.fingerprint, capacity: 1 }));
  assert.equal(sql(`select count(*) from schedule_notification_outbox where event_id=${quoted(auditFor(emptyRequest))}`), "0");

  const mixedSource = createSession(date(144), "12:30", 3);
  const other = createSession(date(145), "12:30", 1);
  const mixedBooking = sql(principalSql(mixedSource, randomUUID(), 3));
  const mixedCandidates = sql(`select id from booking_candidates where booking_id=${quoted(mixedBooking)} order by id`).split("\n");
  sql(`update booking_candidates set candidate_session_id=${quoted(other)} where id=${quoted(mixedCandidates[0])}`);
  sql(`update booking_candidates set candidate_status='nao_compareceu' where id=${quoted(mixedCandidates[1])}`);
  const mixedPreview = movePreview(mixedSource, date(146), "12:30", 1);
  assert.equal(mixedPreview.eligible_candidates, 1);
  assert.equal(mixedPreview.preserved_candidates, 1);
  const mixedRequest = randomUUID();
  const mixedDestination = sql(moveSql({ requestId: mixedRequest, id: mixedSource,
    date: date(146), fingerprint: mixedPreview.fingerprint, capacity: 1 }));
  assert.equal(sql(`select candidate_session_id from booking_candidates where id=${quoted(mixedCandidates[0])}`), other);
  assert.equal(sql(`select candidate_session_id from booking_candidates where id=${quoted(mixedCandidates[1])}`), mixedSource);
  assert.equal(sql(`select candidate_session_id from booking_candidates where id=${quoted(mixedCandidates[2])}`), mixedDestination);
  assert.equal(sql(`select count(*) from schedule_notification_outbox where event_id=${quoted(auditFor(mixedRequest))}`), "1");
  const duplicateSource = createSession(date(147), "12:30", 1);
  sql(principalSql(duplicateSource));
  createSession(date(148), "12:30", 1);
  const duplicatePreview = movePreview(duplicateSource, date(148), "12:30", 1);
  assert.equal(duplicatePreview.can_confirm, false);
  assert.ok(duplicatePreview.conflicts.some(message => /mesclagem/i.test(message)));
  assertSqlRejected(moveSql({ requestId: randomUUID(), id: duplicateSource,
    date: date(148), fingerprint: duplicatePreview.fingerprint, capacity: 1 }), /conflitos impeditivos/i);
  console.log("PASS: sessão vazia, vínculos mistos, ausente preservado e destino duplicado");

  for (const [suffix, table] of [["audit", "schedule_change_events"], ["outbox", "schedule_notification_outbox"]]) {
    const sourceDate = suffix === "audit" ? date(149) : date(151);
    const targetDate = suffix === "audit" ? date(150) : date(152);
    const source = createSession(sourceDate, "12:30", 1);
    const booking = sql(principalSql(source));
    const candidate = candidateOf(booking);
    const preview = movePreview(source, targetDate, "12:30", 1);
    const requestId = randomUUID();
    sql(`create function public.pkg4_fail_${suffix}() returns trigger language plpgsql as $$
      begin raise exception 'forced ${suffix} failure'; end $$`);
    sql(`create trigger pkg4_fail_${suffix} before insert on public.${table}
      for each row execute function public.pkg4_fail_${suffix}()`);
    try {
      assertSqlRejected(moveSql({ requestId, id: source, date: targetDate,
        fingerprint: preview.fingerprint, capacity: 1 }), new RegExp(`forced ${suffix} failure`));
    } finally {
      sql(`drop trigger pkg4_fail_${suffix} on public.${table}`);
      sql(`drop function public.pkg4_fail_${suffix}()`);
    }
    assert.equal(auditFor(requestId), "");
    assert.equal(sql(`select status from test_room_sessions where id=${quoted(source)}`), "aberta");
    assert.equal(sql(`select candidate_session_id from booking_candidates where id=${quoted(candidate)}`), source);
    assert.equal(sql(`select count(*) from test_room_sessions where session_date=${quoted(targetDate)} and start_time='12:30'`), "0");
    assert.equal(sql(`select count(*) from schedule_internal_alerts a join schedule_change_events e on e.id=a.event_id
      where e.request_id=${quoted(requestId)}`), "0");
  }
  console.log("PASS: falha forçada de auditoria e outbox reverte sessão, candidato e alerta");
  assertAuditCounts();
}

async function testBookingStatusLocksAndHistory() {
  const slotDate = new Date(Date.now() + 210 * 86400000).toISOString().slice(0, 10);
  const slotTime = "16:40";
  const session = createSession(slotDate, slotTime, 1);
  const booking = sql(principalSql(session));
  sql(`update bookings set status='cancelado' where id=${quoted(booking)}`);
  const operator = randomUUID();
  const change = (status, note) => `select old_status || '|' || new_status from
    admin_set_booking_status(${quoted(booking)},${quoted(status)},${quoted(note)},${quoted(operator)})`;

  const holder = startTransaction(`begin; select schedule_private.lock_slot(${quoted(slotDate)},${quoted(slotTime)});
    select pg_sleep(3); commit;`);
  try {
    await waitFor("select count(*) from pg_locks where locktype='advisory' and granted and pid <> pg_backend_pid()",
      "1", "lock de status");
    const blocked = docker([...psqlArgs, "-c", `set statement_timeout='700ms'; ${change("confirmado", "Teste lock")}`]);
    assertRejected(blocked, /statement timeout/i);
    await holder.finished;
  } finally {
    if (holder.child.exitCode === null) holder.child.kill();
  }

  const filler = sql(principalSql(session));
  const before = sql(`select count(*) from status_history where booking_id=${quoted(booking)}`);
  assertSqlRejected(change("confirmado", "Sem vagas"), /vagas suficientes/i);
  assert.equal(sql(`select status from bookings where id=${quoted(booking)}`), "cancelado");
  assert.equal(sql(`select count(*) from status_history where booking_id=${quoted(booking)}`), before);
  sql(`update bookings set status='cancelado' where id=${quoted(filler)}`);
  assert.equal(sql(change("confirmado", "Reativacao autorizada")), "cancelado|confirmado");
  assert.equal(sql(`select changed_by from status_history where booking_id=${quoted(booking)}
    and note='Reativacao autorizada'`), operator);
  assertSqlRejected(principalSql(session), /vagas suficientes/i);

  sql(`create function public.fail_status_history() returns trigger language plpgsql as $$
    begin if new.note='Falha de auditoria' then raise exception 'forced history failure'; end if;
      return new; end $$`);
  sql(`create trigger fail_status_history before insert on public.status_history
    for each row execute function public.fail_status_history()`);
  try {
    assertSqlRejected(change("realizado", "Falha de auditoria"), /forced history failure/i);
    assert.equal(sql(`select status from bookings where id=${quoted(booking)}`), "confirmado");
    assert.equal(sql(`select count(*) from status_history where booking_id=${quoted(booking)}
      and note='Falha de auditoria'`), "0");
  } finally {
    sql("drop trigger fail_status_history on public.status_history");
    sql("drop function public.fail_status_history()");
  }
  console.log("PASS: status administrativo compartilha slot lock, valida capacidade e faz rollback do histórico");
}

function completeCandidateSql(candidateId, expectedSessionId) {
  const sessionFilter = expectedSessionId
    ? `candidate_session_id=${quoted(expectedSessionId)}`
    : "candidate_session_id is null";
  return `update booking_candidates set candidate_status='realizado'
    where id=${quoted(candidateId)} and candidate_status='confirmado'
      and archived_at is null and ${sessionFilter} returning id`;
}

function noShowCandidateSql(candidateId, expectedSessionId) {
  const sessionFilter = expectedSessionId
    ? `candidate_session_id=${quoted(expectedSessionId)}`
    : "candidate_session_id is null";
  return `update booking_candidates set candidate_status='nao_compareceu'
    where id=${quoted(candidateId)} and candidate_status='confirmado'
      and archived_at is null and ${sessionFilter} returning id`;
}

async function testCandidateCompletionRaces() {
  const date = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

  const normalSession = createSession(date(160), "12:30", 1);
  const normalCandidate = candidateOf(sql(principalSql(normalSession)));
  assert.equal(sql(completeCandidateSql(normalCandidate, normalSession)), normalCandidate);
  assert.equal(sql(completeCandidateSql(normalCandidate, normalSession)), "");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(normalSession)})`), "1");

  const cancelledSession = createSession(date(161), "12:30", 1);
  const cancelledCandidate = candidateOf(sql(principalSql(cancelledSession)));
  sql(`update booking_candidates set candidate_status='cancelado' where id=${quoted(cancelledCandidate)}`);
  assert.equal(sql(completeCandidateSql(cancelledCandidate, cancelledSession)), "");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(cancelledSession)})`), "0");

  const racingSession = createSession(date(162), "12:30", 1);
  const racingCandidate = candidateOf(sql(principalSql(racingSession)));
  const cancelledFirst = await race(
    `update booking_candidates set candidate_status='cancelado' where id=${quoted(racingCandidate)}`,
    completeCandidateSql(racingCandidate, racingSession),
  );
  assert.equal(cancelledFirst.status, 0, cancelledFirst.stderr);
  assert.equal(cancelledFirst.stdout.trim(), "", "conclusão concorrente não pode reativar cancelado");
  assert.equal(sql(`select candidate_status from booking_candidates where id=${quoted(racingCandidate)}`), "cancelado");
  sql(principalSql(racingSession));
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(racingSession)})`), "1");
  assert.equal(sql(completeCandidateSql(racingCandidate, racingSession)), "");

  const completionWins = createSession(date(163), "12:30", 1);
  const winner = candidateOf(sql(principalSql(completionWins)));
  const cancelAfterCompletion = await race(completeCandidateSql(winner, completionWins),
    `update booking_candidates set candidate_status='cancelado'
      where id=${quoted(winner)} and candidate_status='confirmado' returning id`);
  assert.equal(cancelAfterCompletion.status, 0, cancelAfterCompletion.stderr);
  assert.equal(cancelAfterCompletion.stdout.trim(), "");
  assert.equal(sql(`select candidate_status from booking_candidates where id=${quoted(winner)}`), "realizado");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(completionWins)})`), "1");
  console.log("PASS: conclusão normal, cancelamento prévio e disputa bidirecional sem reocupação");

  const rescheduleSource = createSession(date(164), "12:30", 1);
  const rescheduleTarget = createSession(date(165), "12:30", 1);
  const token = randomUUID();
  const rescheduled = candidateOf(sql(principalSql(rescheduleSource, token)));
  const rescheduleFirst = await race(rescheduleSql(token, rescheduled, rescheduleTarget),
    completeCandidateSql(rescheduled, rescheduleSource));
  assert.equal(rescheduleFirst.status, 0, rescheduleFirst.stderr);
  assert.equal(rescheduleFirst.stdout.trim(), "", "snapshot anterior ao reagendamento deve perder");
  assert.equal(sql(`select candidate_session_id || '|' || candidate_status from booking_candidates
    where id=${quoted(rescheduled)}`), `${rescheduleTarget}|confirmado`);
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(rescheduleSource)})`), "0");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(rescheduleTarget)})`), "1");

  const moveSource = createSession(date(166), "12:30", 1);
  const moved = candidateOf(sql(principalSql(moveSource)));
  const moveTargetDate = date(167);
  const preview = movePreview(moveSource, moveTargetDate, "12:30", 1);
  assert.equal(preview.can_confirm, true);
  const requestId = randomUUID();
  const moveFirst = await race(moveSql({ requestId, id: moveSource, date: moveTargetDate,
    fingerprint: preview.fingerprint, capacity: 1 }), completeCandidateSql(moved, moveSource));
  assert.equal(moveFirst.status, 0, moveFirst.stderr);
  assert.equal(moveFirst.stdout.trim(), "", "snapshot anterior ao remanejamento deve perder");
  const moveTarget = sql(`select destination_session_id from schedule_change_events
    where request_id=${quoted(requestId)}`);
  assert.equal(sql(`select candidate_session_id || '|' || candidate_status from booking_candidates
    where id=${quoted(moved)}`), `${moveTarget}|confirmado`);
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(moveTarget)})`), "1");

  const archivedSession = createSession(date(168), "12:30", 1);
  const archived = candidateOf(sql(principalSql(archivedSession)));
  sql(`update booking_candidates set archived_at=now() where id=${quoted(archived)}`);
  assert.equal(sql(completeCandidateSql(archived, archivedSession)), "");
  assert.equal(sql(`select candidate_status from booking_candidates where id=${quoted(archived)}`), "confirmado");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(archivedSession)})`), "1");

  const manualBooking = sql(manualSql(date(169), "12:30"));
  const manualCandidate = candidateOf(manualBooking);
  assert.equal(sql(completeCandidateSql(manualCandidate, null)), manualCandidate);

  const manualSource = createSession(date(170), "12:30", 1);
  const manualMoved = candidateOf(sql(manualSql(date(170), "12:30")));
  const manualTargetDate = date(171);
  const manualPreview = movePreview(manualSource, manualTargetDate, "12:30", 1);
  assert.equal(manualPreview.can_confirm, true);
  const manualRequestId = randomUUID();
  const manualMoveFirst = await race(moveSql({ requestId: manualRequestId, id: manualSource,
    date: manualTargetDate, fingerprint: manualPreview.fingerprint, capacity: 1 }),
  completeCandidateSql(manualMoved, null));
  assert.equal(manualMoveFirst.status, 0, manualMoveFirst.stderr);
  assert.equal(manualMoveFirst.stdout.trim(), "", "avulso remanejado não aceita snapshot sem sessão");
  const manualTarget = sql(`select destination_session_id from schedule_change_events
    where request_id=${quoted(manualRequestId)}`);
  assert.equal(sql(`select candidate_session_id || '|' || candidate_status from booking_candidates
    where id=${quoted(manualMoved)}`), `${manualTarget}|confirmado`);
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(manualTarget)})`), "1");
  console.log("PASS: reagendamento, remanejamento, arquivamento e avulsos respeitam o vínculo observado");
}

async function testCandidateNoShowRaces() {
  const date = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const activeSession = createSession(date(172), "12:30", 1);
  const active = candidateOf(sql(principalSql(activeSession)));
  assert.equal(sql(noShowCandidateSql(active, activeSession)), active);
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(activeSession)})`), "1");

  const archivedSession = createSession(date(173), "12:30", 1);
  const archived = candidateOf(sql(principalSql(archivedSession)));
  sql(`update booking_candidates set archived_at=now() where id=${quoted(archived)}`);
  assert.equal(sql(noShowCandidateSql(archived, archivedSession)), "");
  assert.equal(sql(`select candidate_status from booking_candidates where id=${quoted(archived)}`), "confirmado");

  const archiveRaceSession = createSession(date(174), "12:30", 1);
  const archiveRaceCandidate = candidateOf(sql(principalSql(archiveRaceSession)));
  const archivedFirst = await race(
    `update booking_candidates set archived_at=now() where id=${quoted(archiveRaceCandidate)}`,
    noShowCandidateSql(archiveRaceCandidate, archiveRaceSession));
  assert.equal(archivedFirst.status, 0, archivedFirst.stderr);
  assert.equal(archivedFirst.stdout.trim(), "", "ausência deve perder para arquivamento concorrente");
  assert.equal(sql(`select candidate_status from booking_candidates where id=${quoted(archiveRaceCandidate)}`),
    "confirmado");

  const cancelSession = createSession(date(175), "12:30", 1);
  const cancelled = candidateOf(sql(principalSql(cancelSession)));
  const cancelledFirst = await race(
    `update booking_candidates set candidate_status='cancelado' where id=${quoted(cancelled)}`,
    noShowCandidateSql(cancelled, cancelSession));
  assert.equal(cancelledFirst.status, 0, cancelledFirst.stderr);
  assert.equal(cancelledFirst.stdout.trim(), "", "ausência deve perder para cancelamento concorrente");
  assert.equal(sql(`select candidate_status from booking_candidates where id=${quoted(cancelled)}`), "cancelado");
  assert.equal(sql(`select schedule_private.occupied_spots(${quoted(cancelSession)})`), "0");
  console.log("PASS: ausência ativa, arquivamento e cancelamento concorrentes preservam o histórico");

  const rescheduleSource = createSession(date(176), "12:30", 1);
  const rescheduleTarget = createSession(date(177), "12:30", 1);
  const token = randomUUID();
  const rescheduled = candidateOf(sql(principalSql(rescheduleSource, token)));
  const rescheduledFirst = await race(rescheduleSql(token, rescheduled, rescheduleTarget),
    noShowCandidateSql(rescheduled, rescheduleSource));
  assert.equal(rescheduledFirst.status, 0, rescheduledFirst.stderr);
  assert.equal(rescheduledFirst.stdout.trim(), "", "ausência não pode usar sessão anterior ao reagendamento");
  assert.equal(sql(`select candidate_session_id || '|' || candidate_status from booking_candidates
    where id=${quoted(rescheduled)}`), `${rescheduleTarget}|confirmado`);

  const moveSource = createSession(date(178), "12:30", 1);
  const moved = candidateOf(sql(principalSql(moveSource)));
  const targetDate = date(179);
  const preview = movePreview(moveSource, targetDate, "12:30", 1);
  assert.equal(preview.can_confirm, true);
  const requestId = randomUUID();
  const movedFirst = await race(moveSql({ requestId, id: moveSource, date: targetDate,
    fingerprint: preview.fingerprint, capacity: 1 }), noShowCandidateSql(moved, moveSource));
  assert.equal(movedFirst.status, 0, movedFirst.stderr);
  assert.equal(movedFirst.stdout.trim(), "", "ausência não pode usar sessão anterior ao remanejamento");
  const moveTarget = sql(`select destination_session_id from schedule_change_events
    where request_id=${quoted(requestId)}`);
  assert.equal(sql(`select candidate_session_id || '|' || candidate_status from booking_candidates
    where id=${quoted(moved)}`), `${moveTarget}|confirmado`);
  assert.equal(sql(`select count(*) from schedule_change_candidate_impacts
    where event_id=${quoted(auditFor(requestId))} and candidate_id=${quoted(moved)} and action='moved'`), "1");

  const legacy = candidateOf(sql(manualSql(date(180), "12:30")));
  assert.equal(sql(noShowCandidateSql(legacy, null)), legacy);
  const manualSource = createSession(date(181), "12:30", 1);
  const manualMoved = candidateOf(sql(manualSql(date(181), "12:30")));
  const manualPreview = movePreview(manualSource, date(182), "12:30", 1);
  assert.equal(manualPreview.can_confirm, true);
  const manualRequestId = randomUUID();
  const manualMovedFirst = await race(moveSql({ requestId: manualRequestId, id: manualSource,
    date: date(182), fingerprint: manualPreview.fingerprint, capacity: 1 }),
  noShowCandidateSql(manualMoved, null));
  assert.equal(manualMovedFirst.status, 0, manualMovedFirst.stderr);
  assert.equal(manualMovedFirst.stdout.trim(), "", "avulso não pode usar vínculo nulo após remanejamento");
  assert.equal(sql(`select candidate_status from booking_candidates where id=${quoted(manualMoved)}`), "confirmado");
  console.log("PASS: ausência respeita reagendamento, remanejamento e avulsos legados");
}

if (docker(["image", "inspect", image]).status !== 0) {
  throw new Error(`Imagem PostgreSQL local indisponível: ${image}. Nenhum banco remoto será usado.`);
}

let started = false;
try {
  checkedDocker(["run", "--pull=never", "--rm", "-d", "--name", container,
    "-e", "POSTGRES_PASSWORD=local_test_only", image]);
  started = true;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (docker(["exec", container, "pg_isready", "-U", "postgres"]).status === 0) break;
    if (attempt === 39) throw new Error("PostgreSQL descartável não iniciou.");
    await delay(250);
  }
  // pg_isready may see the image's temporary initialization server.
  await delay(3000);
  await waitFor("select 1", "1", "servidor PostgreSQL definitivo");
  sql(BASE_SCHEMA.replace(
    "create role anon; create role authenticated; create role service_role bypassrls;",
    "",
  ));
  for (const migration of [
    "202609160001_add_booking_type_demand_requester_archive.sql",
    "202609210001_allow_unclassified_principal_bookings.sql",
    "202610130001_schedule_configuration_foundation.sql",
    "202610130002_integrate_booking_slot_locks.sql",
    "20261014165450_schedule_configuration_admin.sql",
    "20261015144435_schedule_intelligent_rescheduling.sql",
    "202610190001_guard_admin_booking_status.sql",
  ]) {
    sql(readFileSync(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8"));
  }
  console.log("PASS: migration final aplicada somente no PostgreSQL descartável");
  for (const [table, expected] of [
    ["schedule_change_events", "t|t|f|f"],
    ["schedule_internal_alerts", "t|t|t|f"],
    ["schedule_notification_outbox", "t|t|t|f"],
    ["schedule_internal_alert_overview", "t|f|f|f"],
  ]) {
    assert.equal(sql(`select has_table_privilege('service_role','${table}','SELECT'),
      has_table_privilege('service_role','${table}','INSERT'),
      has_table_privilege('service_role','${table}','UPDATE'),
      has_table_privilege('service_role','${table}','DELETE')`), expected, table);
  }
  assert.equal(sql(`select has_function_privilege('anon',
    'public.reschedule_public_candidate(text,uuid,uuid)','EXECUTE'),
    has_function_privilege('authenticated',
    'public.reschedule_public_candidate(text,uuid,uuid)','EXECUTE'),
    has_function_privilege('service_role',
    'public.reschedule_public_candidate(text,uuid,uuid)','EXECUTE')`), "f|f|t");
  console.log("PASS: grants mínimos da service_role nas estruturas novas");
  await testSlotLock("commit");
  await testSlotLock("rollback");
  await testCompetingWorkers();
  await testBookingRaces();
  await testRescheduleRaces();
  await testFutureAdminContract();
  await testAdminCreateAndAvulsos();
  await testAdminMoveToAvulsos();
  await testAdminRaces();
  await testIntelligentMove();
  await testIntelligentMoveRaces();
  await testIntelligentMoveAdminRaces();
  await testIntelligentMoveFailuresAndHistory();
  await testBookingStatusLocksAndHistory();
  await testCandidateCompletionRaces();
  await testCandidateNoShowRaces();
} finally {
  if (started) checkedDocker(["stop", container], undefined, 30000);
}
