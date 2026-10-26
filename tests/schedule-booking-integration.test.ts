import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createTestDatabase, applyMigration } from "./database-fixture.mjs";

async function setup() {
  const db = await createTestDatabase();
  await applyMigration(db);
  for (const migration of [
    "202610130001_schedule_configuration_foundation.sql",
    "202610130002_integrate_booking_slot_locks.sql",
  ]) {
    await db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8"));
  }
  return db;
}

const dateAfter = (days: number) =>
  new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

function principalPayload(sessionId: string | null, token: string, modality = "presencial") {
  return JSON.stringify({
    assessment_modality: modality,
    session_id: sessionId,
    company_name: "Empresa",
    contact_name: "Contato",
    contact_email: "contato@example.test",
    service_company: "lince",
    public_token: token,
  });
}

const candidates = JSON.stringify([
  { candidate_name: "Primeiro", desired_role: "Analista" },
  { candidate_name: "Segundo", desired_role: "Analista" },
]);

test("principal booking and individual reschedule preserve capacity and other candidates", async () => {
  const db = await setup();
  try {
    const source = randomUUID(), destination = randomUUID(), token = randomUUID();
    await db.query(`insert into test_room_sessions(id,session_date,start_time,capacity)
      values ($1,$2,'08:30',2),($3,$4,'08:30',1)`, [source, dateAfter(10), destination, dateAfter(11)]);
    const booking = (await db.query("select create_principal_booking($1::jsonb,$2::jsonb) id",
      [principalPayload(source, token), candidates])).rows[0].id;
    const before = (await db.query("select id,candidate_session_id from booking_candidates where booking_id=$1 order by candidate_name",
      [booking])).rows;
    assert.equal(before.length, 2);
    assert.deepEqual(before.map((row) => row.candidate_session_id), [source, source]);
    await db.query("update booking_candidates set candidate_session_id=null where id=$1", [before[0].id]);
    assert.equal((await db.query("select demand from bookings where id=$1", [booking])).rows[0].demand, null);
    assert.equal((await db.query("select schedule_private.occupied_spots($1) n", [source])).rows[0].n, 2);

    assert.equal((await db.query("select reschedule_public_candidate($1,$2,$3) ok",
      [token, before[0].id, destination])).rows[0].ok, true);
    assert.equal((await db.query("select reschedule_public_candidate($1,$2,$3) ok",
      [token, before[0].id, destination])).rows[0].ok, true);
    const after = (await db.query("select candidate_session_id,rescheduled_at from booking_candidates where booking_id=$1 order by candidate_name",
      [booking])).rows;
    assert.deepEqual(after.map((row) => row.candidate_session_id), [destination, source]);
    assert.equal(after[0].rescheduled_at, null);
    assert.equal((await db.query("select schedule_private.occupied_spots($1) n", [source])).rows[0].n, 1);
    assert.equal((await db.query("select schedule_private.occupied_spots($1) n", [destination])).rows[0].n, 1);
    await assert.rejects(db.query("select reschedule_public_candidate($1,$2,$3)",
      [token, before[1].id, destination]), /nao possui vagas/i);
    await assert.rejects(db.query("select reschedule_public_candidate($1,$2,$3)",
      [randomUUID(), before[1].id, destination]), /Agendamento nao encontrado/i);
    await assert.rejects(db.query("select reschedule_public_candidate($1,$2,$3)",
      [token, randomUUID(), destination]), /Candidato nao encontrado/i);
    await db.query("update booking_candidates set candidate_status='realizado' where id=$1", [before[1].id]);
    await assert.rejects(db.query("select reschedule_public_candidate($1,$2,$3)",
      [token, before[1].id, destination]), /nao pode ser reagendado/i);
    await db.query("update booking_candidates set candidate_status='cancelado' where id=$1", [before[0].id]);
    assert.equal((await db.query("select schedule_private.occupied_spots($1) n", [destination])).rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test("manual booking keeps demand and requester without creating a public session; online has no slot", async () => {
  const db = await setup();
  try {
    const date = dateAfter(12);
    const manualPayload = JSON.stringify({
      scheduled_date: date,
      scheduled_time: "17:15",
      demand: "recrutamento_selecao",
      service_company: "lince",
      requester_email: "operador@example.test",
      company_name: "Empresa",
      contact_name: "Contato",
      contact_email: "contato@example.test",
      public_token: randomUUID(),
    });
    const manual = (await db.query("select create_manual_booking($1::jsonb,$2::jsonb) id", [manualPayload,
      JSON.stringify({ candidate_name: "Avulso", desired_role: "Analista" })])).rows[0].id;
    const booking = (await db.query("select booking_type,demand,requester_email,session_id from bookings where id=$1", [manual])).rows[0];
    assert.deepEqual([booking.booking_type, booking.demand, booking.requester_email, booking.session_id],
      ["avulso", "recrutamento_selecao", "operador@example.test", null]);
    assert.equal((await db.query("select count(*)::int n from test_room_sessions")).rows[0].n, 0);

    const token = randomUUID();
    const online = (await db.query("select create_principal_booking($1::jsonb,$2::jsonb) id",
      [principalPayload(null, token, "online"), candidates])).rows[0].id;
    const onlineCandidate = (await db.query("select id,candidate_session_id from booking_candidates where booking_id=$1 limit 1", [online])).rows[0];
    assert.equal(onlineCandidate.candidate_session_id, null);
    await assert.rejects(db.query("select reschedule_public_candidate($1,$2,$3)",
      [token, onlineCandidate.id, randomUUID()]), /online nao possui sessao presencial/i);
  } finally {
    await db.close();
  }
});

test("failed capacity check rolls back all writes and client roles cannot call reschedule RPC", async () => {
  const db = await setup();
  try {
    const session = randomUUID();
    await db.query("insert into test_room_sessions(id,session_date,start_time,capacity) values ($1,$2,'08:30',1)",
      [session, dateAfter(13)]);
    await assert.rejects(db.query("select create_principal_booking($1::jsonb,$2::jsonb)",
      [principalPayload(session, randomUUID()), candidates]), /vagas suficientes/i);
    assert.equal((await db.query("select count(*)::int n from bookings")).rows[0].n, 0);
    assert.equal((await db.query("select count(*)::int n from booking_candidates")).rows[0].n, 0);
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      await assert.rejects(db.query("select reschedule_public_candidate($1,$2,$3)",
        [randomUUID(), randomUUID(), randomUUID()]), /permission denied/i);
      await db.exec("reset role");
    }
  } finally {
    await db.close();
  }
});

test("all open session statuses remain bookable; historical candidates stay in place", async () => {
  const db = await setup();
  try {
    for (const [index, status] of ["aberta", "aberto", "open", "active", "available"].entries()) {
      const session = randomUUID();
      await db.query("insert into test_room_sessions(id,session_date,start_time,status) values ($1,$2,'08:30',$3)",
        [session, dateAfter(20 + index), status]);
      const booking = (await db.query("select create_principal_booking($1::jsonb,$2::jsonb) id",
        [principalPayload(session, randomUUID()), JSON.stringify([{ candidate_name: "Candidato", desired_role: "Analista" }])])).rows[0].id;
      assert.equal((await db.query("select count(*)::int n from booking_candidates where booking_id=$1", [booking])).rows[0].n, 1);
    }
    const source = randomUUID(), target = randomUUID(), token = randomUUID();
    await db.query("insert into test_room_sessions(id,session_date,start_time) values ($1,$2,'13:30'),($3,$4,'13:30')",
      [source, dateAfter(26), target, dateAfter(27)]);
    const booking = (await db.query("select create_principal_booking($1::jsonb,$2::jsonb) id",
      [principalPayload(source, token), JSON.stringify([{ candidate_name: "Histórico", desired_role: "Analista" }])])).rows[0].id;
    const candidate = (await db.query("select id from booking_candidates where booking_id=$1", [booking])).rows[0].id;
    for (const status of ["cancelado", "realizado", "nao_compareceu"]) {
      await db.query("update booking_candidates set candidate_status=$1 where id=$2", [status, candidate]);
      await assert.rejects(db.query("select reschedule_public_candidate($1,$2,$3)",
        [token, candidate, target]), /nao pode ser reagendado/i);
    }
    await db.query("update booking_candidates set candidate_status='confirmado',archived_at=now() where id=$1", [candidate]);
    await assert.rejects(db.query("select reschedule_public_candidate($1,$2,$3)",
      [token, candidate, target]), /nao pode ser reagendado/i);
    assert.equal((await db.query("select candidate_session_id from booking_candidates where id=$1", [candidate])).rows[0].candidate_session_id, source);
  } finally {
    await db.close();
  }
});
