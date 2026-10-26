import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workspace = resolve(root, "homolog");
const credentials = JSON.parse(readFileSync(resolve(workspace, ".local-operator.json"), "utf8"));
const cli = spawnSync("cmd.exe", ["/d", "/s", "/c",
  "npx.cmd --yes supabase@2.120.0 status --output json"], {
  cwd: workspace, encoding: "utf8", windowsHide: true,
});
assert.equal(cli.status, 0, "Supabase homolog local deve estar ativo");
const status = JSON.parse(cli.stdout);
assert.equal(status.API_URL, "http://127.0.0.1:54321");
assert.equal(new URL(status.DB_URL).hostname, "127.0.0.1");
const admin = createClient(status.API_URL, status.SERVICE_ROLE_KEY);
const anon = createClient(status.API_URL, status.ANON_KEY);
const base = "http://127.0.0.1:3000";
const createdBookings = [];
const createdSessions = [];

function check(result, label) {
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  return result.data;
}

async function post(path, payload, cookie = "") {
  const response = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(payload),
  });
  return { response, body: await response.json() };
}

async function session(id) {
  return check(await admin.from("test_room_sessions_with_availability")
    .select("*").eq("id", id).single(), "consulta de sessao");
}

async function run() {
  const rootPage = await fetch(base);
  assert.equal(rootPage.status, 200);
  const publicPage = await fetch(`${base}/agendamento/sala-testes?empresa=lince`);
  assert.equal(publicPage.status, 200);
  const noLogin = await fetch(`${base}/admin`, { redirect: "manual" });
  assert.ok([301, 302, 303, 307, 308].includes(noLogin.status));
  console.log("PASS: paginas publicas e redirecionamento de Admin sem login");

  const operator = await anon.auth.signInWithPassword({
    email: credentials.operatorEmail, password: credentials.operatorPassword,
  });
  assert.equal(operator.error, null);
  assert.equal(operator.data.user.id, credentials.operatorId);
  const viewer = createClient(status.API_URL, status.ANON_KEY);
  const viewerLogin = await viewer.auth.signInWithPassword({
    email: credentials.viewerEmail, password: credentials.viewerPassword,
  });
  assert.equal(viewerLogin.error, null);
  assert.notEqual(viewerLogin.data.user.id, credentials.operatorId);
  const anonAlerts = await createClient(status.API_URL, status.ANON_KEY)
    .from("schedule_internal_alerts").select("id");
  const viewerAlerts = await viewer.from("schedule_internal_alerts").select("id");
  assert.ok(anonAlerts.error);
  assert.ok(viewerAlerts.error);
  console.log("PASS: Auth local e bloqueio das estruturas administrativas para anon/viewer");

  const login = await post("/api/login", {
    email: credentials.operatorEmail, password: credentials.operatorPassword,
  });
  assert.equal(login.response.status, 200, JSON.stringify(login.body));
  const cookie = login.response.headers.getSetCookie()
    .map((value) => value.split(";", 1)[0]).join("; ");
  assert.ok(cookie.includes("lince_admin_access_token="));
  const adminPage = await fetch(`${base}/admin`, { headers: { Cookie: cookie } });
  assert.equal(adminPage.status, 200);
  console.log("PASS: login e painel Admin usando Auth local");

  const [a, c, d, f] = Array.from({ length: 4 }, () => randomUUID());
  const testDate = new Date(Date.now() + (60 + randomInt(365)) * 86_400_000)
    .toISOString().slice(0, 10);
  check(await admin.from("test_room_sessions").insert([
    { id: a, session_date: testDate, start_time: "13:30", capacity: 15, status: "aberta" },
    { id: c, session_date: testDate, start_time: "14:30", capacity: 1, status: "aberta" },
    { id: d, session_date: testDate, start_time: "15:30", capacity: 15, status: "fechada" },
    { id: f, session_date: testDate, start_time: "08:30", capacity: 15, status: "aberta" },
  ]), "sessoes isoladas");
  createdSessions.push(a, c, d, f);
  const fullBookingId = randomUUID();
  check(await admin.from("bookings").insert({
    id: fullBookingId, session_id: c, company_name: "Empresa Teste Lotada",
    contact_name: "Contato Teste Lotado", contact_email: "lotado@example.test",
    candidates_count: 1, public_token: `homolog-lotado-${fullBookingId}`,
    assessment_modality: "presencial", booking_type: "principal",
  }), "booking da sessao lotada");
  createdBookings.push(fullBookingId);
  check(await admin.from("booking_candidates").insert({
    booking_id: fullBookingId, candidate_name: "Candidato Teste Lotado",
    desired_role: "Analista", candidate_status: "confirmado", candidate_session_id: c,
  }), "ocupacao da sessao lotada");
  assert.equal(Number((await session(a)).occupied_spots), 0);
  assert.equal(Number((await session(c)).available_spots), 0);

  const presencial = await post("/api/bookings", {
    session_id: a, assessment_modality: "presencial", service_company: "lince",
    company_name: "Empresa Teste Homolog", contact_name: "Contato Teste Homolog",
    contact_email: "publico@example.test", contact_phone: "00000000000",
    candidates: [
      { candidate_name: "Candidato Teste Um", desired_role: "Analista" },
      { candidate_name: "Candidato Teste Dois", desired_role: "Analista" },
    ],
  });
  assert.equal(presencial.response.status, 200, JSON.stringify(presencial.body));
  createdBookings.push(presencial.body.booking_id);
  const savedCandidates = check(await admin.from("booking_candidates")
    .select("id,candidate_session_id,candidate_status")
    .eq("booking_id", presencial.body.booking_id).order("id"), "candidatos presenciais");
  assert.equal(savedCandidates.length, 2);
  assert.ok(savedCandidates.every((candidate) => candidate.candidate_session_id === a));
  assert.equal(Number((await session(a)).occupied_spots), 2);
  const statusPage = await fetch(`${base}/status/${presencial.body.public_token}`);
  assert.equal(statusPage.status, 200);
  const detail = await fetch(`${base}/admin/agendamentos/${presencial.body.booking_id}`,
    { headers: { Cookie: cookie } });
  assert.equal(detail.status, 200);
  console.log("PASS: reserva presencial, multiplos candidatos, vagas, status e detalhe Admin");

  const full = await post("/api/bookings", {
    session_id: c, assessment_modality: "presencial", service_company: "lince",
    company_name: "Empresa Teste", contact_name: "Contato Teste",
    contact_email: "lotado@example.test",
    candidates: [{ candidate_name: "Candidato Teste", desired_role: "Analista" }],
  });
  assert.notEqual(full.response.status, 200);
  const closed = await post("/api/bookings", {
    session_id: d, assessment_modality: "presencial", service_company: "lince",
    company_name: "Empresa Teste", contact_name: "Contato Teste",
    contact_email: "fechado@example.test",
    candidates: [{ candidate_name: "Candidato Teste", desired_role: "Analista" }],
  });
  assert.notEqual(closed.response.status, 200);
  console.log("PASS: bloqueio de sessao lotada e fechada");

  const online = await post("/api/bookings", {
    assessment_modality: "online", service_company: "lince",
    company_name: "Empresa Teste Online", contact_name: "Contato Teste Online",
    contact_email: "online@example.test",
    candidates: [{ candidate_name: "Candidato Online", desired_role: "Analista",
      candidate_phone: "00000000000" }],
  });
  assert.equal(online.response.status, 200, JSON.stringify(online.body));
  createdBookings.push(online.body.booking_id);
  const onlineBooking = check(await admin.from("bookings").select("session_id")
    .eq("id", online.body.booking_id).single(), "booking online");
  assert.equal(onlineBooking.session_id, null);
  const onlineCandidate = check(await admin.from("booking_candidates")
    .select("candidate_session_id").eq("booking_id", online.body.booking_id).single(),
  "candidato online");
  assert.equal(onlineCandidate.candidate_session_id, null);
  console.log("PASS: solicitacao online sem sessao presencial");

  const countBefore = await admin.from("test_room_sessions")
    .select("id", { count: "exact", head: true });
  assert.equal(countBefore.error, null);
  const sessionCountBefore = countBefore.count;
  const manual = await post("/api/admin/bookings/create-manual", {
    company_name: "Empresa Manual Teste", contact_name: "Contato Manual Teste",
    contact_email: "manual@example.test", candidate_name: "Candidato Manual Teste",
    desired_role: "Analista", demand: "avaliacao_psicologica",
    scheduled_date: testDate,
    scheduled_time: "11:00",
  }, cookie);
  assert.equal(manual.response.status, 200, JSON.stringify(manual.body));
  createdBookings.push(manual.body.booking_id);
  const manualBooking = check(await admin.from("bookings")
    .select("session_id,booking_type")
    .eq("id", manual.body.booking_id).single(), "booking avulso");
  assert.equal(manualBooking.session_id, null);
  assert.equal(manualBooking.booking_type, "avulso");
  const countAfter = await admin.from("test_room_sessions")
    .select("id", { count: "exact", head: true });
  assert.equal(countAfter.error, null);
  const sessionCountAfter = countAfter.count;
  assert.equal(sessionCountAfter, sessionCountBefore);
  console.log("PASS: avulso sem criar sessao publica");

  const moved = await post("/api/public/candidates/reschedule", {
    token: presencial.body.public_token,
    candidate_id: savedCandidates[0].id,
    new_session_id: f,
  });
  assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
  const afterMove = check(await admin.from("booking_candidates")
    .select("id,candidate_session_id").eq("booking_id", presencial.body.booking_id),
  "candidatos apos reagendamento");
  assert.equal(afterMove.find((item) => item.id === savedCandidates[0].id).candidate_session_id, f);
  assert.equal(afterMove.find((item) => item.id === savedCandidates[1].id).candidate_session_id, a);
  assert.equal(Number((await session(a)).occupied_spots), 1);
  console.log("PASS: reagendamento individual preserva o outro candidato");

  const eventId = randomUUID();
  const event = check(await admin.from("schedule_change_events").insert({
    id: eventId, request_id: randomUUID(), operator_user_id: credentials.operatorId,
    operation: "move", source_session_id: a, destination_session_id: f,
    old_date: (await session(a)).session_date, old_time: "13:30",
    new_date: (await session(f)).session_date, new_time: "08:30",
    old_capacity: 15, new_capacity: 15, old_status: "aberta", new_status: "aberta",
    affected_candidates: 1, affected_bookings: 1, reason: "Evento ficticio de teste local",
  }).select("id").single(), "evento de auditoria");
  assert.equal(event.id, eventId);
  check(await admin.from("schedule_change_booking_impacts").insert({
    event_id: eventId, booking_id: presencial.body.booking_id,
    booking_type: "principal", assessment_modality: "presencial",
    company_name: "Empresa Teste Homolog", contact_email: "publico@example.test",
  }), "impacto de booking");
  check(await admin.from("schedule_internal_alerts").insert({ event_id: eventId }), "alerta");
  const outbox = check(await admin.from("schedule_notification_outbox").insert({
    event_id: eventId, booking_id: presencial.body.booking_id,
    recipient_email: "publico@example.test", company_name: "Empresa Teste Homolog",
    email_subject: "", email_body: "", old_date: (await session(a)).session_date,
    old_time: "13:30", new_date: (await session(f)).session_date, new_time: "08:30",
  }).select("id,state,email_subject").single(), "outbox");
  assert.equal(outbox.state, "pending");
  assert.ok(outbox.email_subject);
  const duplicate = await admin.from("schedule_notification_outbox").insert({
    event_id: eventId, booking_id: presencial.body.booking_id,
    recipient_email: "publico@example.test", company_name: "Empresa Teste Homolog",
    email_subject: "", email_body: "", old_date: (await session(a)).session_date,
    old_time: "13:30", new_date: (await session(f)).session_date, new_time: "08:30",
  });
  assert.ok(duplicate.error);
  let foundCurrent = false;
  for (let batch = 0; batch < 20 && !foundCurrent; batch++) {
    const claimed = check(await admin.rpc("claim_schedule_notifications", { p_limit: 50 }), "claim");
    assert.ok(claimed.length > 0);
    for (const notification of claimed) {
      foundCurrent ||= notification.id === outbox.id;
      const retried = check(await admin.rpc("finish_schedule_notification", {
        p_id: notification.id, p_lease_token: notification.lease_token,
        p_provider_message_id: null, p_error: "Falha simulada local",
      }), "retry");
      assert.equal(retried, true);
    }
  }
  assert.equal(foundCurrent, true);
  const finalOutbox = check(await admin.from("schedule_notification_outbox")
    .select("state,last_error").eq("id", outbox.id).single(), "estado da outbox");
  assert.equal(finalOutbox.state, "retry");
  const overview = check(await admin.from("schedule_internal_alert_overview")
    .select("notification_state").eq("event_id", eventId).single(), "alerta interno");
  assert.equal(overview.notification_state, "retry");
  console.log("PASS: auditoria, alerta, deduplicacao, falha e retry sem enviar email");
}

try {
  await run();
  console.log("PASS: integracao Supabase local e Next concluida");
} finally {
  if (createdBookings.length > 0) {
    const result = await admin.from("bookings").delete().in("id", createdBookings);
    if (result.error) console.error("Limpeza de bookings de teste falhou.");
  }
  if (createdSessions.length > 0) {
    const result = await admin.from("test_room_sessions").delete().in("id", createdSessions);
    if (result.error) console.error("Limpeza de sessoes de teste falhou.");
  }
}
