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
const cli = spawnSync("cmd.exe", ["/d", "/s", "/c",
  "npx.cmd --yes supabase@2.120.0 status --output json"], {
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

async function api(path, method = "GET", body, cookie = "") {
  const response = await fetch(base + path, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

function addDays(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

async function isolatedDates() {
  const [sessions, bookings] = await Promise.all([
    admin.from("test_room_sessions").select("session_date").order("session_date", { ascending: false }).limit(1),
    admin.from("bookings").select("scheduled_date").not("scheduled_date", "is", null)
      .order("scheduled_date", { ascending: false }).limit(1),
  ]);
  const latest = [addDays(new Date().toISOString().slice(0, 10), 160),
    ...data(sessions, "sessions").map(row => row.session_date),
    ...data(bookings, "bookings").map(row => row.scheduled_date)].sort().at(-1);
  return [addDays(latest, 3), addDays(latest, 4), addDays(latest, 5), addDays(latest, 6)];
}

async function run() {
  const [sourceDate, targetDate, staleSourceDate, staleTargetDate] = await isolatedDates();
  const operator = data(await auth.auth.signInWithPassword({
    email: credentials.operatorEmail, password: credentials.operatorPassword,
  }), "operator");
  const cookie = `lince_admin_access_token=${operator.session.access_token}`;
  const viewer = createClient(status.API_URL, status.ANON_KEY);
  const viewerSession = data(await viewer.auth.signInWithPassword({
    email: credentials.viewerEmail, password: credentials.viewerPassword,
  }), "viewer");
  const viewerCookie = `lince_admin_access_token=${viewerSession.session.access_token}`;

  assert.equal((await api("/api/admin/schedule/alerts")).status, 401);
  assert.equal((await api("/api/admin/schedule/alerts", "GET", undefined, viewerCookie)).status, 403);
  assert.equal((await api("/api/admin/schedule/notifications/process", "POST")).status, 401);
  const direct = await viewer.rpc("admin_preview_schedule_move", {
    p_session_id: randomUUID(), p_new_date: targetDate, p_new_time: "17:30",
    p_new_capacity: 2, p_new_status: "aberta",
  });
  assert.ok(direct.error);

  const create = await api("/api/admin/schedule/sessions", "POST", {
    requestId: randomUUID(), date: sourceDate, time: "17:30", capacity: 3,
    status: "aberta", reason: "Teste de remanejamento local",
  }, cookie);
  assert.equal(create.status, 200, JSON.stringify(create.body));
  const source = create.body.sessionId;
  const bookingId = randomUUID();
  data(await admin.from("bookings").insert({ id: bookingId, session_id: source,
    assessment_modality: "presencial", booking_type: "principal", company_name: "Empresa Fictícia",
    contact_name: "Contato Local", contact_email: "local@example.test", candidates_count: 3,
    public_token: randomUUID(), status: "confirmado", service_company: "lince",
  }), "booking");
  const candidates = data(await admin.from("booking_candidates").insert([
    { booking_id: bookingId, candidate_session_id: source, candidate_name: "Candidato Ativo", desired_role: "Teste", candidate_status: "confirmado" },
    { booking_id: bookingId, candidate_session_id: source, candidate_name: "Candidato Ativo 2", desired_role: "Teste", candidate_status: "confirmado" },
    { booking_id: bookingId, candidate_session_id: source, candidate_name: "Candidato Histórico", desired_role: "Teste", candidate_status: "realizado" },
  ]).select("id, candidate_status"), "candidates");
  const active = candidates.filter(candidate => candidate.candidate_status === "confirmado").map(candidate => candidate.id);
  const historical = candidates.find(candidate => candidate.candidate_status === "realizado").id;

  const form = { date: targetDate, time: "17:30", capacity: 2, status: "aberta", reason: "Mudança de horário local" };
  const previewPath = `/api/admin/schedule/sessions/${source}/move-preview`;
  const movePath = `/api/admin/schedule/sessions/${source}/move`;
  assert.equal((await api(previewPath, "POST", form)).status, 401);
  assert.equal((await api(previewPath, "POST", form, viewerCookie)).status, 403);
  const preview = await api(previewPath, "POST", form, cookie);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.preview.eligible_candidates, 2);
  assert.equal(preview.body.preview.preserved_candidates, 1);
  assert.equal(preview.body.preview.email_count, 1);
  assert.equal(preview.body.preview.can_confirm, true);
  assert.equal(data(await admin.from("test_room_sessions").select("id")
    .eq("session_date", targetDate).eq("start_time", "17:30"), "preview no writes").length, 0);
  const requestId = randomUUID();
  const command = { ...form, requestId, fingerprint: preview.body.preview.fingerprint };
  assert.equal((await api(movePath, "POST", command)).status, 401);
  const moved = await api(movePath, "POST", command, cookie);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const destination = moved.body.sessionId;
  assert.notEqual(destination, source);
  for (const id of active) assert.equal(data(await admin.from("booking_candidates").select("candidate_session_id")
    .eq("id", id).single(), "active").candidate_session_id, destination);
  assert.equal(data(await admin.from("booking_candidates").select("candidate_session_id")
    .eq("id", historical).single(), "historical").candidate_session_id, source);
  assert.equal(data(await admin.from("test_room_sessions").select("status")
    .eq("id", source).single(), "source").status, "fechada");
  const event = data(await admin.from("schedule_change_events").select("*")
    .eq("request_id", requestId).single(), "event");
  assert.equal(event.moved_candidates, 2);
  assert.equal(event.preserved_candidates, 1);
  const outbox = data(await admin.from("schedule_notification_outbox").select("*")
    .eq("event_id", event.id).single(), "outbox");
  assert.equal(outbox.state, "delivered", "captura local deve confirmar após COMMIT");
  const captured = resolve(workspace, ".mail-capture", `${outbox.id}.json`);
  assert.ok(existsSync(captured), "e-mail fictício deve estar capturado localmente");
  assert.match(readFileSync(captured, "utf8"), /Empresa Fictícia/);
  const replay = await api(movePath, "POST", command, cookie);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.sessionId, destination);
  assert.equal(data(await admin.from("schedule_notification_outbox").select("id")
    .eq("event_id", event.id), "dedup").length, 1);
  assert.equal((await api(movePath, "POST", { ...command, reason: "Outro motivo" }, cookie)).status, 409);

  const alerts = await api("/api/admin/schedule/alerts", "GET", undefined, cookie);
  assert.equal(alerts.status, 200);
  const alert = alerts.body.alerts.find(item => item.event_id === event.id);
  assert.ok(alert);
  assert.equal(alert.notification_state, "delivered");
  assert.equal(alert.read_at, null);
  assert.equal((await api(`/api/admin/schedule/alerts/${alert.id}/read`, "POST", undefined, cookie)).status, 200);
  const alertAfter = data(await admin.from("schedule_internal_alerts").select("read_at")
    .eq("id", alert.id).single(), "alert read");
  assert.ok(alertAfter.read_at);
  assert.equal(data(await admin.from("schedule_notification_outbox").select("state")
    .eq("id", outbox.id).single(), "delivery unchanged").state, "delivered");
  console.log("PASS: autorização, prévia, remanejamento HTTP, histórico, alerta e captura local deduplicada");

  const staleCreate = await api("/api/admin/schedule/sessions", "POST", {
    requestId: randomUUID(), date: staleSourceDate, time: "17:30", capacity: 2,
    status: "aberta", reason: "Teste de prévia desatualizada",
  }, cookie);
  assert.equal(staleCreate.status, 200);
  const staleSource = staleCreate.body.sessionId;
  const stalePreview = await api(`/api/admin/schedule/sessions/${staleSource}/move-preview`, "POST",
    { ...form, date: staleTargetDate }, cookie);
  assert.equal(stalePreview.status, 200);
  const staleBooking = data(await admin.from("bookings").insert({ session_id: staleSource,
    assessment_modality: "presencial", booking_type: "principal", company_name: "Empresa Local",
    contact_name: "Contato Local", contact_email: "stale@example.test", candidates_count: 1,
    public_token: randomUUID(), status: "confirmado", service_company: "lince",
  }).select("id").single(), "stale booking");
  data(await admin.from("booking_candidates").insert({ booking_id: staleBooking.id,
    candidate_session_id: staleSource, candidate_name: "Novo candidato", desired_role: "Teste", candidate_status: "confirmado",
  }), "stale candidate");
  const staleMove = await api(`/api/admin/schedule/sessions/${staleSource}/move`, "POST", {
    ...form, date: staleTargetDate, requestId: randomUUID(), fingerprint: stalePreview.body.preview.fingerprint,
  }, cookie);
  assert.equal(staleMove.status, 409);
  console.log("PASS: prévia HTTP obsoleta não modifica o banco");
}

await run();
