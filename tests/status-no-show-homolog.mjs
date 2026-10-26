import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workspace = resolve(root, "homolog");
assert.equal(existsSync(resolve(workspace, "supabase/.temp/linked-project.json")), false);
const cli = spawnSync("cmd.exe", ["/d", "/s", "/c", "npx.cmd --yes supabase@2.120.0 status --output json"], {
  cwd: workspace, encoding: "utf8", windowsHide: true,
});
assert.equal(cli.status, 0, "Supabase local deve estar ativo");
const status = JSON.parse(cli.stdout);
assert.equal(status.API_URL, "http://127.0.0.1:54321");
assert.equal(new URL(status.DB_URL).hostname, "127.0.0.1");
const admin = createClient(status.API_URL, status.SERVICE_ROLE_KEY);
const auth = createClient(status.API_URL, status.ANON_KEY);
const credentials = JSON.parse(readFileSync(resolve(workspace, ".local-operator.json"), "utf8"));
const base = "http://127.0.0.1:3000";

function data(result, label) {
  assert.equal(result.error, null, `${label}: ${result.error?.message}`);
  return result.data;
}

async function api(path, body, cookie = "") {
  const response = await fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function addDays(date, count) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + count);
  return value.toISOString().slice(0, 10);
}

async function isolatedDates() {
  const [sessions, bookings] = await Promise.all([
    admin.from("test_room_sessions").select("session_date").order("session_date", { ascending: false }).limit(1),
    admin.from("bookings").select("scheduled_date").not("scheduled_date", "is", null)
      .order("scheduled_date", { ascending: false }).limit(1),
  ]);
  const latest = [addDays(new Date().toISOString().slice(0, 10), 180),
    ...data(sessions, "sessions").map(row => row.session_date),
    ...data(bookings, "bookings").map(row => row.scheduled_date)].sort().at(-1);
  return Array.from({ length: 10 }, (_, index) => addDays(latest, index + 2));
}

async function addSession(date, time, capacity = 2) {
  const id = randomUUID();
  data(await admin.from("test_room_sessions").insert({ id, session_date: date, start_time: time,
    capacity, status: "aberta" }), "session");
  return id;
}

async function addBooking({ sessionId = null, date = null, time = null,
  type = "principal", bookingStatus = "confirmado", candidateSessions = [null] }) {
  const id = randomUUID();
  data(await admin.from("bookings").insert({ id, session_id: sessionId,
    assessment_modality: "presencial", booking_type: type,
    scheduled_date: date, scheduled_time: time,
    demand: type === "avulso" ? "avaliacao_psicologica" : null,
    company_name: "Empresa Fictícia", contact_name: "Contato Local",
    contact_email: "local@example.test", candidates_count: candidateSessions.length,
    public_token: randomUUID(), status: bookingStatus, service_company: "lince",
  }), "booking");
  const rows = candidateSessions.map((candidateSessionId, index) => ({
    booking_id: id, candidate_session_id: candidateSessionId,
    candidate_name: `Candidato Fictício ${index + 1}`, desired_role: "Teste",
    candidate_status: "confirmado",
  }));
  const candidates = data(await admin.from("booking_candidates").insert(rows)
    .select("id, candidate_session_id"), "candidates");
  return { id, candidates };
}

async function move(source, date, time, capacity, cookie) {
  const form = { date, time, capacity, status: "aberta", reason: "Teste local de horário efetivo" };
  const preview = await api(`/api/admin/schedule/sessions/${source}/move-preview`, form, cookie);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.preview.can_confirm, true);
  const result = await api(`/api/admin/schedule/sessions/${source}/move`, {
    ...form, requestId: randomUUID(), fingerprint: preview.body.preview.fingerprint,
  }, cookie);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.sessionId;
}

function displayDate(date) {
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit", month: "2-digit", timeZone: "UTC", weekday: "long", year: "numeric",
  }).format(new Date(`${date}T00:00:00Z`));
}

async function checkNoShow(candidateId, date, time, cookie, wrongDate) {
  const response = await api("/api/admin/candidates/mark-no-show", { candidate_id: candidateId }, cookie);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.success, true);
  assert.ok(response.body.no_show_notified_at, "captura local deve registrar notificação");
  const path = resolve(workspace, ".mail-capture", `no-show-${candidateId}.json`);
  assert.ok(existsSync(path), "e-mail deve estar capturado localmente");
  const captured = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(captured.to, "local@example.test");
  assert.ok(captured.html.includes(displayDate(date)), `Data errada no e-mail: ${date}`);
  assert.ok(captured.html.includes(time.slice(0, 5)), `Horário errado no e-mail: ${time}`);
  if (wrongDate) assert.equal(captured.html.includes(displayDate(wrongDate)), false);
  assert.equal(data(await admin.from("booking_candidates").select("candidate_status")
    .eq("id", candidateId).single(), "candidate status").candidate_status, "nao_compareceu");
}

async function run() {
  const dates = await isolatedDates();
  const operator = data(await auth.auth.signInWithPassword({
    email: credentials.operatorEmail, password: credentials.operatorPassword,
  }), "operator");
  const cookie = `lince_admin_access_token=${operator.session.access_token}`;
  const viewer = data(await auth.auth.signInWithPassword({
    email: credentials.viewerEmail, password: credentials.viewerPassword,
  }), "viewer");
  const viewerCookie = `lince_admin_access_token=${viewer.session.access_token}`;

  const baseSession = await addSession(dates[0], "08:30", 5);
  const statusBooking = await addBooking({ sessionId: baseSession });
  const statusBody = { booking_id: statusBooking.id, new_status: "aguardando_informacoes",
    note: "Teste autorizado", changed_by: viewer.user.id };
  assert.equal((await api("/api/update-status", statusBody)).status, 401);
  assert.equal((await api("/api/update-status", statusBody, viewerCookie)).status, 403);
  const changed = await api("/api/update-status", statusBody, cookie);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.old_status, "confirmado");
  const history = data(await admin.from("status_history").select("old_status,new_status,changed_by,note")
    .eq("booking_id", statusBooking.id).single(), "history");
  assert.equal(history.changed_by, operator.user.id);
  assert.equal(history.new_status, "aguardando_informacoes");

  const fullSession = await addSession(dates[1], "08:30", 1);
  const cancelled = await addBooking({ sessionId: fullSession, bookingStatus: "cancelado" });
  await addBooking({ sessionId: fullSession });
  const failed = await api("/api/update-status", {
    booking_id: cancelled.id, new_status: "confirmado", note: "Sem vagas",
  }, cookie);
  assert.equal(failed.status, 409, JSON.stringify(failed.body));
  assert.equal(data(await admin.from("bookings").select("status").eq("id", cancelled.id).single(), "unchanged").status,
    "cancelado");
  assert.equal(data(await admin.from("status_history").select("id").eq("booking_id", cancelled.id), "no partial").length, 0);
  console.log("PASS: API de status exige autorização, valida capacidade e grava histórico do operador");

  const guarded = await addBooking({ sessionId: baseSession });
  const guardedId = guarded.candidates[0].id;
  const guardedPayload = { candidate_id: guardedId, operator_user_id: operator.user.id };
  assert.equal((await api("/api/admin/candidates/mark-no-show", guardedPayload)).status, 401);
  assert.equal((await api("/api/admin/candidates/mark-no-show", guardedPayload, viewerCookie)).status, 403);
  const unchanged = data(await admin.from("booking_candidates")
    .select("candidate_status,no_show_notified_at").eq("id", guardedId).single(), "unauthorized no-show");
  assert.equal(unchanged.candidate_status, "confirmado");
  assert.equal(unchanged.no_show_notified_at, null);
  assert.equal(existsSync(resolve(workspace, ".mail-capture", `no-show-${guardedId}.json`)), false);
  await checkNoShow(guardedId, dates[0], "08:30", cookie);
  console.log("PASS: não comparecimento nega anônimo e usuário sem permissão, sem efeito colateral");

  const completedSession = await addSession(dates[8], "08:30", 2);
  const completedBooking = await addBooking({ sessionId: completedSession,
    candidateSessions: [completedSession] });
  const completedId = completedBooking.candidates[0].id;
  const completedPayload = { candidate_id: completedId };
  assert.equal((await api("/api/admin/candidates/mark-completed", completedPayload)).status, 401);
  assert.equal((await api("/api/admin/candidates/mark-completed", completedPayload, viewerCookie)).status, 403);
  const completed = await api("/api/admin/candidates/mark-completed", completedPayload, cookie);
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.equal((await api("/api/admin/candidates/mark-completed", completedPayload, cookie)).status, 409);
  assert.equal(data(await admin.from("booking_candidates").select("candidate_status")
    .eq("id", completedId).single(), "completed candidate").candidate_status, "realizado");

  const cancelledBooking = await addBooking({ sessionId: completedSession });
  const cancelledId = cancelledBooking.candidates[0].id;
  data(await admin.from("booking_candidates").update({ candidate_status: "cancelado" })
    .eq("id", cancelledId), "cancel candidate");
  assert.equal((await api("/api/admin/candidates/mark-completed", { candidate_id: cancelledId }, cookie)).status, 409);
  const archivedBooking = await addBooking({ sessionId: completedSession });
  const archivedId = archivedBooking.candidates[0].id;
  data(await admin.from("booking_candidates").update({ archived_at: new Date().toISOString() })
    .eq("id", archivedId), "archive candidate");
  assert.equal((await api("/api/admin/candidates/mark-completed", { candidate_id: archivedId }, cookie)).status, 409);
  assert.equal(data(await admin.from("booking_candidates").select("candidate_status")
    .eq("id", archivedId).single(), "archived candidate").candidate_status, "confirmado");
  console.log("PASS: realizado exige admin e rejeita repetição, cancelado e arquivado sem escrita");

  for (const { id, bookingId, expectedStatus } of [
    { id: cancelledId, bookingId: cancelledBooking.id, expectedStatus: "cancelado" },
    { id: archivedId, bookingId: archivedBooking.id, expectedStatus: "confirmado" },
  ]) {
    const rejected = await api("/api/admin/candidates/mark-no-show", { candidate_id: id }, cookie);
    assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
    const unchangedCandidate = data(await admin.from("booking_candidates")
      .select("candidate_status,no_show_notified_at").eq("id", id).single(), "rejected no-show");
    assert.equal(unchangedCandidate.candidate_status, expectedStatus);
    assert.equal(unchangedCandidate.no_show_notified_at, null);
    assert.equal(data(await admin.from("status_history").select("id")
      .eq("booking_id", bookingId), "unchanged history").length, 0);
    assert.equal(existsSync(resolve(workspace, ".mail-capture", `no-show-${id}.json`)), false);
  }
  console.log("PASS: ausência rejeita cancelado e arquivado sem e-mail ou histórico parcial");

  const individualSession = await addSession(dates[2], "13:30");
  const split = await addBooking({ sessionId: baseSession, candidateSessions: [null, individualSession] });
  await checkNoShow(split.candidates[0].id, dates[0], "08:30", cookie, dates[2]);
  await checkNoShow(split.candidates[1].id, dates[2], "13:30", cookie, dates[0]);

  const movedSource = await addSession(dates[3], "08:30");
  const movedBooking = await addBooking({ sessionId: movedSource, candidateSessions: [movedSource] });
  const movedTo = await move(movedSource, dates[4], "13:30", 2, cookie);
  assert.equal(data(await admin.from("booking_candidates").select("candidate_session_id")
    .eq("id", movedBooking.candidates[0].id).single(), "admin move").candidate_session_id, movedTo);
  await checkNoShow(movedBooking.candidates[0].id, dates[4], "13:30", cookie, dates[3]);

  const legacy = await addBooking({ type: "avulso", date: dates[5], time: "09:40" });
  await checkNoShow(legacy.candidates[0].id, dates[5], "09:40", cookie);
  const manualSource = await addSession(dates[6], "08:30");
  const manual = await addBooking({ type: "avulso", date: dates[6], time: "08:30" });
  const manualDestination = await move(manualSource, dates[7], "13:30", 2, cookie);
  assert.equal(data(await admin.from("booking_candidates").select("candidate_session_id")
    .eq("id", manual.candidates[0].id).single(), "manual move").candidate_session_id, manualDestination);
  await checkNoShow(manual.candidates[0].id, dates[7], "13:30", cookie, dates[6]);
  console.log("PASS: e-mails capturados usam sessão original, individual, administrativa e avulsos");

  const already = await addBooking({ sessionId: baseSession });
  data(await admin.from("booking_candidates").update({ no_show_notified_at: new Date().toISOString() })
    .eq("id", already.candidates[0].id), "prior notification");
  const repeated = await api("/api/admin/candidates/mark-no-show", {
    candidate_id: already.candidates[0].id,
  }, cookie);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.already_notified, true);
  assert.equal(existsSync(resolve(workspace, ".mail-capture", `no-show-${already.candidates[0].id}.json`)), false);
  console.log("PASS: notificação anterior não gera novo e-mail");
}

await run();
