import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PGlite } from "@electric-sql/pglite";
import { createTestDatabase, applyMigration } from "./database-fixture.mjs";
import { isScheduleAdminUser } from "../lib/scheduleAdminPolicy";
import {
  processScheduleNotifications,
  scheduleNotificationIdempotencyKey,
  type ScheduleNotification,
} from "../lib/scheduleNotificationProcessor";

async function setup() {
  const db = await createTestDatabase();
  await applyMigration(db);
  await db.exec(await readFile(new URL(
    "../supabase/migrations/202610130001_schedule_configuration_foundation.sql",
    import.meta.url,
  ), "utf8"));
  return db;
}

async function eventWithBooking(db: PGlite) {
  const event = randomUUID();
  const booking = randomUUID();
  const request = randomUUID();
  await db.query(`insert into schedule_change_events
    (id, request_id, operator_user_id, operation, old_date, old_time, new_date, new_time,
      old_capacity, new_capacity, old_status, new_status, affected_candidates,
      affected_bookings, reason)
    values ($1,$2,$3,'move','2026-10-13','13:30','2026-10-14','08:30',15,15,
      'aberta','aberta',1,1,'Mudança operacional')`, [event, request, randomUUID()]);
  await db.query(`insert into schedule_change_booking_impacts
    (event_id, booking_id, booking_type, assessment_modality, company_name, contact_email)
    values ($1,$2,'principal','presencial','Cliente','cliente@example.test')`, [event, booking]);
  return { event, booking, request };
}

test("schedule authorization is explicit and fails closed", () => {
  const allowed = randomUUID();
  const other = randomUUID();
  assert.equal(isScheduleAdminUser(allowed, undefined), false);
  assert.equal(isScheduleAdminUser(allowed, ""), false);
  assert.equal(isScheduleAdminUser(allowed, `${allowed},invalid`), false);
  assert.equal(isScheduleAdminUser(other, allowed), false);
  assert.equal(isScheduleAdminUser(allowed, allowed.toUpperCase()), true);
});

test("audit is append-only, idempotent and survives deleted source records", async () => {
  const db = await setup();
  try {
    const { event, booking, request } = await eventWithBooking(db);
    const candidate = randomUUID();
    await db.query(`insert into bookings(id,assessment_modality,company_name,contact_name,
      contact_email,candidates_count,public_token,demand)
      values ($1,'online','Cliente','Contato','cliente@example.test',1,'historical','avaliacao_psicologica')`, [booking]);
    await db.query(`insert into booking_candidates(id,booking_id,candidate_name,desired_role)
      values ($1,$2,'Histórico','Cargo')`, [candidate, booking]);
    await db.query(`insert into schedule_change_candidate_impacts
      (event_id,candidate_id,booking_id,previous_session_id,next_session_id,
        candidate_status,eligible,action)
      values ($1,$2,$3,$4,$5,'confirmado',true,'moved')`,
      [event, candidate, booking, randomUUID(), randomUUID()]);
    await assert.rejects(db.query(`insert into schedule_change_events
      (request_id,operator_user_id,operation,reason)
      values ($1,$2,'create','Duplicado')`, [request, randomUUID()]), /unique|duplicate/i);
    await assert.rejects(db.query("update schedule_change_events set reason='Outro' where id=$1", [event]), /append-only/i);
    await assert.rejects(db.query("delete from schedule_change_candidate_impacts where event_id=$1", [event]), /append-only/i);
    assert.equal((await db.query("select count(*)::int n from schedule_change_candidate_impacts")).rows[0].n, 1);

    await db.exec("begin");
    const rolledBackEvent = randomUUID(), rolledBackBooking = randomUUID();
    await db.query(`insert into schedule_change_events
      (id,request_id,operator_user_id,operation,reason)
      values ($1,$2,$3,'create','Rollback')`, [rolledBackEvent, randomUUID(), randomUUID()]);
    await db.query(`insert into schedule_change_booking_impacts
      (event_id,booking_id,booking_type,assessment_modality,company_name,contact_email)
      values ($1,$2,'principal','presencial','Cliente','cliente@example.test')`, [rolledBackEvent, rolledBackBooking]);
    await db.query("insert into schedule_internal_alerts(event_id) values ($1)", [rolledBackEvent]);
    await db.query(`insert into schedule_notification_outbox
      (event_id,booking_id,recipient_email,company_name,old_date,old_time,new_date,new_time)
      values ($1,$2,'cliente@example.test','Cliente','2026-10-13','13:30','2026-10-14','08:30')`,
      [rolledBackEvent, rolledBackBooking]);
    await db.exec("rollback");
    assert.equal((await db.query("select count(*)::int n from schedule_change_events")).rows[0].n, 1);
    assert.equal((await db.query("select count(*)::int n from schedule_internal_alerts")).rows[0].n, 0);
    assert.equal((await db.query("select count(*)::int n from claim_schedule_notifications(10)")).rows[0].n, 0);
    await db.query("delete from bookings where id=$1", [booking]);
    assert.equal((await db.query("select booking_id from schedule_change_booking_impacts where event_id=$1", [event])).rows[0].booking_id, booking);
    assert.equal((await db.query("select candidate_id from schedule_change_candidate_impacts where event_id=$1", [event])).rows[0].candidate_id, candidate);
  } finally {
    await db.close();
  }
});

test("alerts separate read state from delivery and private tables deny client roles", async () => {
  const db = await setup();
  try {
    const { event, booking } = await eventWithBooking(db);
    const alert = randomUUID();
    await db.query("insert into schedule_internal_alerts(id,event_id) values ($1,$2)", [alert, event]);
    await db.query(`insert into schedule_notification_outbox
      (event_id,booking_id,recipient_email,company_name,old_date,old_time,new_date,new_time)
      values ($1,$2,'cliente@example.test','Cliente','2026-10-13','13:30','2026-10-14','08:30')`, [event, booking]);
    await assert.rejects(db.query(`insert into schedule_notification_outbox
      (event_id,booking_id,recipient_email,company_name,old_date,old_time,new_date,new_time)
      values ($1,$2,'cliente@example.test','Cliente','2026-10-13','13:30','2026-10-14','08:30')`, [event, booking]), /unique|duplicate/i);
    const payload = (await db.query("select email_subject,email_body from schedule_notification_outbox")).rows[0];
    assert.match(payload.email_subject, /Alteração de agendamento confirmada/);
    assert.match(payload.email_body, /Cliente/);
    assert.match(payload.email_body, /13\/10\/2026.*13:30/s);
    assert.match(payload.email_body, /14\/10\/2026.*08:30/s);
    assert.doesNotMatch(`${payload.email_subject} ${payload.email_body}`, /avaliação psicológica|demanda|responda a este e-mail/i);
    await assert.rejects(db.query("update schedule_notification_outbox set email_body='outro'"), /immutable/i);
    const overview = (await db.query("select notification_state,read_at,affected_candidates from schedule_internal_alert_overview")).rows[0];
    assert.equal(overview.notification_state, "pending");
    assert.equal(overview.read_at, null);
    assert.equal(overview.affected_candidates, 1);
    await db.exec("set role anon");
    try {
      await assert.rejects(db.query("select * from schedule_internal_alert_overview"), /permission denied/i);
      await assert.rejects(db.query("select * from claim_schedule_notifications(1)"), /permission denied/i);
    } finally {
      await db.exec("reset role");
    }
  } finally {
    await db.close();
  }
});

test("admin structures deny anon/authenticated and grant service_role only required privileges", async () => {
  const db = await setup();
  try {
    const tables = [
      ["schedule_change_events", "SELECT,INSERT"],
      ["schedule_change_booking_impacts", "SELECT,INSERT"],
      ["schedule_change_candidate_impacts", "SELECT,INSERT"],
      ["schedule_internal_alerts", "SELECT,INSERT,UPDATE"],
      ["schedule_notification_outbox", "SELECT,INSERT,UPDATE"],
      ["schedule_internal_alert_overview", "SELECT"],
    ];
    for (const [table, grants] of tables) {
      for (const role of ["anon", "authenticated"]) {
        assert.equal((await db.query("select has_table_privilege($1,$2,'SELECT') allowed", [role, table])).rows[0].allowed, false);
        assert.equal((await db.query("select has_table_privilege($1,$2,'INSERT') allowed", [role, table])).rows[0].allowed, false);
      }
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        assert.equal(
          (await db.query("select has_table_privilege('service_role',$1,$2) allowed", [table, privilege])).rows[0].allowed,
          grants.split(",").includes(privilege),
          `${table}: ${privilege}`,
        );
      }
    }
    for (const role of ["anon", "authenticated"]) {
      assert.equal((await db.query("select has_schema_privilege($1,'schedule_private','USAGE') allowed", [role])).rows[0].allowed, false);
      assert.equal((await db.query("select has_function_privilege($1,'public.claim_schedule_notifications(integer)','EXECUTE') allowed", [role])).rows[0].allowed, false);
      await db.exec(`set role ${role}`);
      try {
        await assert.rejects(db.query("select * from schedule_change_events"), /permission denied/i);
        await assert.rejects(db.query("select * from schedule_internal_alert_overview"), /permission denied/i);
      } finally {
        await db.exec("reset role");
      }
    }
    assert.equal((await db.query("select has_function_privilege('service_role','public.claim_schedule_notifications(integer)','EXECUTE') allowed")).rows[0].allowed, true);
  } finally {
    await db.close();
  }
});

test("outbox retries failed delivery and records success without sending real email", async () => {
  const db = await setup();
  try {
    const { event, booking } = await eventWithBooking(db);
    await db.query("insert into schedule_internal_alerts(event_id) values ($1)", [event]);
    await db.query(`insert into schedule_notification_outbox
      (event_id,booking_id,recipient_email,company_name,old_date,old_time,new_date,new_time)
      values ($1,$2,'cliente@example.test','Cliente','2026-10-13','13:30','2026-10-14','08:30')`, [event, booking]);
    const dependencies = {
      async claim() {
        const rows = (await db.query("select * from claim_schedule_notifications(1)")).rows;
        return rows as never;
      },
      async send() { throw new Error("Resend indisponível"); },
      async finish(item: { id: string; lease_token: string }, providerId: string | null, error: string | null) {
        const result = await db.query("select finish_schedule_notification($1,$2,$3,$4) ok", [item.id, item.lease_token, providerId, error]);
        return result.rows[0].ok as boolean;
      },
    };
    assert.deepEqual(await processScheduleNotifications(dependencies), {
      claimed: 1, delivered: 0, failed: 1, unacknowledged: 0,
    });
    assert.equal((await db.query("select state,attempts,last_error from schedule_notification_outbox")).rows[0].state, "retry");
    await db.query("update schedule_notification_outbox set next_attempt_at=now()");
    const second = await processScheduleNotifications({
      ...dependencies,
      async send() { return "provider-123"; },
    });
    assert.deepEqual(second, { claimed: 1, delivered: 1, failed: 0, unacknowledged: 0 });
    const row = (await db.query("select state,attempts,provider_message_id from schedule_notification_outbox")).rows[0];
    assert.deepEqual([row.state, row.attempts, row.provider_message_id], ["delivered", 2, "provider-123"]);
    const alert = (await db.query("select notification_state,read_at from schedule_internal_alert_overview")).rows[0];
    assert.deepEqual([alert.notification_state, alert.read_at], ["delivered", null]);
    assert.deepEqual(await processScheduleNotifications(dependencies), { claimed: 0, delivered: 0, failed: 0, unacknowledged: 0 });
  } finally {
    await db.close();
  }
});

test("outbox stops automatic retries before provider idempotency expires", async () => {
  const db = await setup();
  try {
    const { event, booking } = await eventWithBooking(db);
    await db.query(`insert into schedule_notification_outbox
      (event_id,booking_id,recipient_email,company_name,old_date,old_time,new_date,new_time,created_at)
      values ($1,$2,'cliente@example.test','Cliente','2026-10-13','13:30','2026-10-14','08:30',
        now() - interval '21 hours')`, [event, booking]);
    assert.equal((await db.query("select count(*)::int n from claim_schedule_notifications(1)")).rows[0].n, 0);
    assert.equal((await db.query("select state from schedule_notification_outbox")).rows[0].state, "manual_review");
  } finally {
    await db.close();
  }
});

test("expired lease can be reclaimed and an old lease cannot confirm delivery", async () => {
  const db = await setup();
  try {
    const { event, booking } = await eventWithBooking(db);
    await db.query(`insert into schedule_notification_outbox
      (event_id,booking_id,recipient_email,company_name,old_date,old_time,new_date,new_time)
      values ($1,$2,'cliente@example.test','Cliente','2026-10-13','13:30','2026-10-14','08:30')`, [event, booking]);
    const first = (await db.query("select id,lease_token from claim_schedule_notifications(1)")).rows[0];
    assert.equal((await db.query("select count(*)::int n from claim_schedule_notifications(1)")).rows[0].n, 0);
    await db.query("update schedule_notification_outbox set leased_until=now() - interval '1 second' where id=$1", [first.id]);
    const second = (await db.query("select id,lease_token from claim_schedule_notifications(1)")).rows[0];
    assert.equal(second.id, first.id);
    assert.notEqual(second.lease_token, first.lease_token);
    assert.equal((await db.query("select finish_schedule_notification($1,$2,'stale-provider',null) ok", [first.id, first.lease_token])).rows[0].ok, false);
    assert.equal((await db.query("select finish_schedule_notification($1,$2,'provider-current',null) ok", [second.id, second.lease_token])).rows[0].ok, true);
    assert.equal((await db.query("select provider_message_id from schedule_notification_outbox")).rows[0].provider_message_id, "provider-current");
  } finally {
    await db.close();
  }
});

test("provider acceptance with lost database acknowledgement retries using one idempotency key", async () => {
  const db = await setup();
  try {
    const { event, booking } = await eventWithBooking(db);
    await db.query(`insert into schedule_notification_outbox
      (event_id,booking_id,recipient_email,company_name,old_date,old_time,new_date,new_time)
      values ($1,$2,'cliente@example.test','Cliente','2026-10-13','13:30','2026-10-14','08:30')`, [event, booking]);
    const providerRequests: string[] = [];
    const providerAccepted = new Set<string>();
    let loseAcknowledgement = true;
    const dependencies = {
      async claim() {
        return (await db.query("select * from claim_schedule_notifications(1)")).rows as ScheduleNotification[];
      },
      async send(item: ScheduleNotification) {
        const key = scheduleNotificationIdempotencyKey(item);
        providerRequests.push(key);
        providerAccepted.add(key);
        return "provider-one-message";
      },
      async finish(item: ScheduleNotification, providerId: string | null, error: string | null) {
        if (loseAcknowledgement) {
          loseAcknowledgement = false;
          throw new Error("Falha ao confirmar no banco");
        }
        return (await db.query("select finish_schedule_notification($1,$2,$3,$4) ok", [item.id, item.lease_token, providerId, error])).rows[0].ok as boolean;
      },
    };
    assert.deepEqual(await processScheduleNotifications(dependencies), {
      claimed: 1, delivered: 0, failed: 0, unacknowledged: 1,
    });
    assert.equal((await db.query("select state from schedule_notification_outbox")).rows[0].state, "processing");
    await db.query("update schedule_notification_outbox set leased_until=now() - interval '1 second'");
    assert.deepEqual(await processScheduleNotifications(dependencies), {
      claimed: 1, delivered: 1, failed: 0, unacknowledged: 0,
    });
    assert.equal(providerRequests.length, 2);
    assert.equal(providerAccepted.size, 1);
    assert.equal((await db.query("select state,attempts from schedule_notification_outbox")).rows[0].state, "delivered");
    assert.equal((await db.query("select attempts from schedule_notification_outbox")).rows[0].attempts, 2);
  } finally {
    await db.close();
  }
});

test("occupancy includes principal overrides and avulsos, excludes online/cancelled", async () => {
  const db = await setup();
  try {
    const first = randomUUID(), second = randomUUID();
    await db.query("insert into test_room_sessions(id,session_date,start_time) values ($1,'2026-10-14','08:30'),($2,'2026-10-15','08:30')", [first, second]);
    const principal = randomUUID(), manual = randomUUID(), online = randomUUID();
    await db.query(`insert into bookings(id,session_id,company_name,contact_name,contact_email,
      candidates_count,public_token,demand) values ($1,$2,'Principal','Contato','c@example.test',1,'p1','avaliacao_psicologica')`, [principal, first]);
    await db.query(`insert into booking_candidates(booking_id,candidate_session_id,candidate_name,desired_role)
      values ($1,$2,'Presencial','Cargo')`, [principal, second]);
    await db.query(`insert into bookings(id,booking_type,session_id,scheduled_date,scheduled_time,
      company_name,contact_name,contact_email,candidates_count,public_token,demand)
      values ($1,'avulso',null,'2026-10-14','08:30','Avulso','Contato','a@example.test',1,'a1','avaliacao_psicologica')`, [manual]);
    await db.query(`insert into booking_candidates(booking_id,candidate_name,desired_role,candidate_status,archived_at)
      values ($1,'Avulso','Cargo','nao_compareceu',now())`, [manual]);
    await db.query(`insert into bookings(id,assessment_modality,session_id,company_name,contact_name,
      contact_email,candidates_count,public_token,demand)
      values ($1,'online',null,'Online','Contato','o@example.test',1,'o1','avaliacao_psicologica')`, [online]);
    await db.query("insert into booking_candidates(booking_id,candidate_name,desired_role) values ($1,'Online','Cargo')", [online]);
    const spots = async (id: string) => (await db.query("select schedule_private.occupied_spots($1) n", [id])).rows[0].n;
    assert.equal(await spots(first), 1);
    assert.equal(await spots(second), 1);
    await db.query("update booking_candidates set candidate_status='cancelado' where booking_id=$1", [principal]);
    assert.equal(await spots(second), 0);
    await db.query("update booking_candidates set candidate_status='realizado' where booking_id=$1", [manual]);
    assert.equal(await spots(first), 1);
  } finally {
    await db.close();
  }
});
