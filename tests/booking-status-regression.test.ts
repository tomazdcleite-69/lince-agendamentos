import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { createTestDatabase, applyMigration } from "./database-fixture.mjs";
import { isBookingStatusAdminUser } from "../lib/scheduleAdminPolicy";

async function setup() {
  const db = await createTestDatabase();
  await applyMigration(db);
  for (const migration of [
    "202610130001_schedule_configuration_foundation.sql",
    "202610130002_integrate_booking_slot_locks.sql",
    "20261014165450_schedule_configuration_admin.sql",
    "20261015144435_schedule_intelligent_rescheduling.sql",
    "202610190001_guard_admin_booking_status.sql",
  ]) {
    await db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), "utf8"));
  }
  return db;
}

function bookingPayload(sessionId: string | null, modality: string) {
  return JSON.stringify({
    assessment_modality: modality, session_id: sessionId,
    company_name: "Empresa Teste", contact_name: "Contato Teste",
    contact_email: "contato@example.test", service_company: "lince",
    public_token: randomUUID(),
  });
}

const oneCandidate = JSON.stringify([{ candidate_name: "Candidato Teste", desired_role: "Analista" }]);

async function single<T extends Record<string, unknown>>(db: PGlite, query: string, params: string[]) {
  return (await db.query<T>(query, params)).rows[0];
}

test("booking status authorization reuses the schedule allowlist without trusting authentication alone", () => {
  const operator = randomUUID(), other = randomUUID();
  assert.equal(isBookingStatusAdminUser(operator, undefined, operator), true);
  assert.equal(isBookingStatusAdminUser(other, undefined, operator), false);
  assert.equal(isBookingStatusAdminUser(operator, undefined, undefined), false);
  assert.equal(isBookingStatusAdminUser(operator, other, operator), false);
  assert.equal(isBookingStatusAdminUser(operator, `${operator},invalid`, operator), false);
  assert.equal(isBookingStatusAdminUser(operator, operator, undefined), true);
});

test("booking status reactivation checks capacity and writes history atomically", async () => {
  const db = await setup();
  try {
    const session = randomUUID(), operator = randomUUID();
    await db.query("insert into test_room_sessions(id,session_date,start_time,capacity) values ($1,'2099-11-17','08:30',1)", [session]);
    const cancelled = (await single<{ id: string }>(db, "select create_principal_booking($1::jsonb,$2::jsonb) id",
      [bookingPayload(session, "presencial"), oneCandidate])).id;
    await db.query("update bookings set status='cancelado' where id=$1", [cancelled]);
    await db.query("select create_principal_booking($1::jsonb,$2::jsonb)",
      [bookingPayload(session, "presencial"), oneCandidate]);
    const before = (await single<{ n: number }>(db, "select count(*)::int n from status_history where booking_id=$1", [cancelled])).n;
    await assert.rejects(db.query("select * from admin_set_booking_status($1,'confirmado','Reabrir',$2)",
      [cancelled, operator]), /vagas suficientes/i);
    assert.equal((await single<{ status: string }>(db, "select status from bookings where id=$1", [cancelled])).status, "cancelado");
    assert.equal((await single<{ n: number }>(db, "select count(*)::int n from status_history where booking_id=$1", [cancelled])).n, before);

    const filler = (await single<{ id: string }>(db, "select id from bookings where session_id=$1 and id<>$2", [session, cancelled])).id;
    await db.query("update bookings set status='cancelado' where id=$1", [filler]);
    const result = await single<{ old_status: string; new_status: string }>(db,
      "select * from admin_set_booking_status($1,'confirmado','Reabrir',$2)", [cancelled, operator]);
    assert.deepEqual(result, { old_status: "cancelado", new_status: "confirmado" });
    const history = await single<{ old_status: string; new_status: string; changed_by: string; note: string }>(db,
      "select old_status,new_status,changed_by,note from status_history where booking_id=$1 order by created_at desc, id desc limit 1", [cancelled]);
    assert.equal(history.old_status, "cancelado");
    assert.equal(history.new_status, "confirmado");
    assert.equal(history.changed_by, operator);
    assert.equal(history.note, "Reabrir");
  } finally {
    await db.close();
  }
});

test("history insertion failure rolls back booking status; client roles cannot call RPC", async () => {
  const db = await setup();
  try {
    const operator = randomUUID();
    const booking = (await single<{ id: string }>(db, "select create_principal_booking($1::jsonb,$2::jsonb) id",
      [bookingPayload(null, "online"), oneCandidate])).id;
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      try {
        await assert.rejects(db.query("select * from admin_set_booking_status($1,'realizado','Teste',$2)",
          [booking, operator]), /permission denied/i);
      } finally {
        await db.exec("reset role");
      }
    }
    await db.exec(`create function public.reject_status_history_test() returns trigger language plpgsql as $$
      begin if new.note = 'Falhar' then raise exception 'historico indisponivel'; end if; return new; end $$;
      create trigger reject_status_history_test before insert on public.status_history
        for each row execute function public.reject_status_history_test();`);
    const before = (await single<{ n: number }>(db, "select count(*)::int n from status_history where booking_id=$1", [booking])).n;
    await assert.rejects(db.query("select * from admin_set_booking_status($1,'realizado','Falhar',$2)",
      [booking, operator]), /historico indisponivel/i);
    assert.equal((await single<{ status: string }>(db, "select status from bookings where id=$1", [booking])).status, "confirmado");
    assert.equal((await single<{ n: number }>(db, "select count(*)::int n from status_history where booking_id=$1", [booking])).n, before);
    await db.query("update bookings set status='cancelado' where id=$1", [booking]);
    await db.query("select * from admin_set_booking_status($1,'confirmado','Online',$2)", [booking, operator]);
    assert.equal((await single<{ status: string }>(db, "select status from bookings where id=$1", [booking])).status, "confirmado");
  } finally {
    await db.close();
  }
});

test("reactivation checks every individual slot, including legacy and moved avulsos", async () => {
  const db = await setup();
  try {
    const operator = randomUUID();
    const a = randomUUID(), b = randomUUID(), legacy = randomUUID(), moved = randomUUID();
    await db.query(`insert into test_room_sessions(id,session_date,start_time,capacity) values
      ($1,'2099-11-20','08:30',1),($2,'2099-11-21','13:30',1),
      ($3,'2099-11-22','09:40',1),($4,'2099-11-23','14:20',1)`, [a, b, legacy, moved]);

    const split = (await single<{ id: string }>(db,
      "select create_principal_booking($1::jsonb,$2::jsonb) id",
      [bookingPayload(a, "presencial"), oneCandidate])).id;
    await db.query("insert into booking_candidates(booking_id,candidate_session_id,candidate_name,desired_role) values ($1,$2,'Segundo','Analista')",
      [split, b]);
    await db.query("update bookings set status='cancelado' where id=$1", [split]);
    const fillerB = (await single<{ id: string }>(db,
      "select create_principal_booking($1::jsonb,$2::jsonb) id",
      [bookingPayload(b, "presencial"), oneCandidate])).id;
    await assert.rejects(db.query("select * from admin_set_booking_status($1,'confirmado','Split',$2)",
      [split, operator]), /vagas suficientes/i);
    assert.equal((await single<{ status: string }>(db, "select status from bookings where id=$1", [split])).status,
      "cancelado");
    await db.query("update bookings set status='cancelado' where id=$1", [fillerB]);
    await db.query("select * from admin_set_booking_status($1,'confirmado','Split',$2)", [split, operator]);
    assert.equal((await single<{ n: number }>(db,
      "select schedule_private.occupied_spots($1)::int n", [a])).n, 1);
    assert.equal((await single<{ n: number }>(db,
      "select schedule_private.occupied_spots($1)::int n", [b])).n, 1);

    const manual = randomUUID();
    await db.query(`insert into bookings(id,booking_type,assessment_modality,scheduled_date,scheduled_time,
      demand,company_name,contact_name,contact_email,candidates_count,public_token,status)
      values ($1,'avulso','presencial','2099-11-22','09:40','avaliacao_psicologica',
      'Empresa','Contato','contato@example.test',2,$2,'cancelado')`, [manual, randomUUID()]);
    await db.query(`insert into booking_candidates(booking_id,candidate_name,desired_role,candidate_status)
      values ($1,'Legado','Analista','confirmado')`, [manual]);
    await db.query(`insert into booking_candidates(booking_id,candidate_session_id,candidate_name,desired_role,candidate_status)
      values ($1,$2,'Remanejado','Analista','confirmado')`, [manual, moved]);
    const fillerMoved = (await single<{ id: string }>(db,
      "select create_principal_booking($1::jsonb,$2::jsonb) id",
      [bookingPayload(moved, "presencial"), oneCandidate])).id;
    await assert.rejects(db.query("select * from admin_set_booking_status($1,'confirmado','Avulso',$2)",
      [manual, operator]), /vagas suficientes/i);
    await db.query("update bookings set status='cancelado' where id=$1", [fillerMoved]);
    const fillerLegacy = (await single<{ id: string }>(db,
      "select create_principal_booking($1::jsonb,$2::jsonb) id",
      [bookingPayload(legacy, "presencial"), oneCandidate])).id;
    await assert.rejects(db.query("select * from admin_set_booking_status($1,'confirmado','Avulso',$2)",
      [manual, operator]), /vagas suficientes/i);
    await db.query("update bookings set status='cancelado' where id=$1", [fillerLegacy]);
    await db.query("select * from admin_set_booking_status($1,'confirmado','Avulso',$2)", [manual, operator]);
    assert.equal((await single<{ n: number }>(db,
      "select schedule_private.occupied_spots($1)::int n", [legacy])).n, 1);
    assert.equal((await single<{ n: number }>(db,
      "select schedule_private.occupied_spots($1)::int n", [moved])).n, 1);
  } finally {
    await db.close();
  }
});
