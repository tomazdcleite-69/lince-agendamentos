import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workspace = resolve(root, "homolog");
assert.equal(readFileSync(resolve(workspace, "supabase/config.toml"), "utf8").includes("project_id ="), true);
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

async function api(path, method = "GET", body, cookie = "") {
  const response = await fetch(base + path, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

function publicBooking(sessionId, count = 1) {
  return api("/api/bookings", "POST", {
    session_id: sessionId, assessment_modality: "presencial", service_company: "lince",
    company_name: "Empresa Fictícia", contact_name: "Responsável Fictício",
    contact_email: "reserva@example.test", contact_phone: "00000000000",
    candidates: Array.from({ length: count }, (_, index) => ({
      candidate_name: `Candidato ${index + 1}`, desired_role: "Teste",
    })),
  });
}

function expectData(result, label) {
  assert.equal(result.error, null, `${label}: ${result.error?.message}`);
  return result.data;
}

async function overview(id) {
  return expectData(await admin.from("schedule_admin_session_overview").select("*").eq("id", id).single(), "overview");
}

function addDays(dateKey, days) {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function isolatedTestDate() {
  const [sessions, bookings] = await Promise.all([
    admin.from("test_room_sessions").select("session_date")
      .order("session_date", { ascending: false }).limit(1),
    admin.from("bookings").select("scheduled_date").not("scheduled_date", "is", null)
      .order("scheduled_date", { ascending: false }).limit(1),
  ]);
  const latest = [
    addDays(new Date().toISOString().slice(0, 10), 149),
    ...expectData(sessions, "latest session").map(row => row.session_date),
    ...expectData(bookings, "latest booking").map(row => row.scheduled_date),
  ].sort().at(-1);
  return offset => addDays(latest, offset + 2);
}

async function run() {
  const testDate = await isolatedTestDate();
  const slotDate = testDate(0);
  const slotTime = "18:10";
  assert.equal((await api("/api/admin/schedule/sessions")).status, 401);
  const viewerLogin = expectData(await auth.auth.signInWithPassword({
    email: credentials.viewerEmail, password: credentials.viewerPassword,
  }), "viewer auth");
  assert.ok(viewerLogin.session);
  const viewerCookie = `lince_admin_access_token=${viewerLogin.session.access_token}`;
  assert.equal((await api("/api/admin/schedule/sessions", "GET", undefined, viewerCookie)).status, 403);
  const login = await api("/api/login", "POST", {
    email: credentials.operatorEmail, password: credentials.operatorPassword,
  });
  assert.equal(login.status, 200);
  const signIn = expectData(await auth.auth.signInWithPassword({
    email: credentials.operatorEmail, password: credentials.operatorPassword,
  }), "operator auth");
  const cookie = `lince_admin_access_token=${signIn.session.access_token}`;
  const secondAuth = createClient(status.API_URL, status.ANON_KEY);
  const secondSignIn = expectData(await secondAuth.auth.signInWithPassword({
    email: credentials.secondOperatorEmail, password: credentials.secondOperatorPassword,
  }), "second operator auth");
  const secondCookie = `lince_admin_access_token=${secondSignIn.session.access_token}`;
  assert.notEqual(secondSignIn.user.id, signIn.user.id);
  const directAnon = await createClient(status.API_URL, status.ANON_KEY)
    .from("schedule_admin_session_overview").select("id").limit(1);
  const directAuthenticated = await auth.from("schedule_admin_session_overview").select("id").limit(1);
  assert.ok(directAnon.error);
  assert.ok(directAuthenticated.error);
  const directRpc = await secondAuth.rpc("admin_create_schedule_session", {
    p_request_id: randomUUID(), p_operator_user_id: secondSignIn.user.id,
    p_date: slotDate, p_time: slotTime, p_capacity: 1,
    p_status: "aberta", p_reason: "Acesso direto negado",
  });
  assert.ok(directRpc.error, "authenticated nao pode chamar a RPC administrativa diretamente");
  assert.equal((await fetch(base + "/admin/configuracao-agenda", { headers: { Cookie: cookie } })).status, 200);
  const requestId = randomUUID();
  const create = { requestId, date: slotDate, time: slotTime, capacity: 2,
    status: "fechada", reason: "Teste de criação local" };
  const first = await api("/api/admin/schedule/sessions", "POST", create, cookie);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const replay = await api("/api/admin/schedule/sessions", "POST", create, cookie);
  assert.equal(replay.status, 200);
  assert.equal(first.body.sessionId, replay.body.sessionId);
  const id = first.body.sessionId;
  assert.equal((await overview(id)).status, "fechada");
  const publicView = expectData(await admin.from("test_room_sessions_with_availability")
    .select("id").eq("id", id), "public view");
  assert.equal(publicView.length, 0);
  const duplicate = await api("/api/admin/schedule/sessions", "POST", { ...create, requestId: randomUUID() }, cookie);
  assert.equal(duplicate.status, 409);
  const raceDate = testDate(1);
  const raceTime = "19:10";
  const race = await Promise.all([1, 2].map(() => api("/api/admin/schedule/sessions", "POST",
    { ...create, requestId: randomUUID(), date: raceDate, time: raceTime }, cookie)));
  assert.deepEqual(race.map(result => result.status).sort(), [200, 409]);

  let current = await overview(id);
  const update = (session, values) => api(`/api/admin/schedule/sessions/${id}`, "PATCH", {
    requestId: randomUUID(), expected: session,
    date: session.session_date, time: session.start_time.slice(0, 5),
    capacity: session.capacity, status: session.status, reason: "Teste de edição local", ...values,
  }, cookie);
  const opened = await update(current, { status: "aberta" });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const stale = await update(current, { capacity: 4 });
  assert.equal(stale.status, 409);
  current = await overview(id);
  assert.equal(current.status, "aberta");
  assert.equal((await update(current, { capacity: 3 })).status, 200);
  current = await overview(id);
  assert.equal(current.capacity, 3);
  const edits = await Promise.all([4, 5].map((capacity, index) => api(
    `/api/admin/schedule/sessions/${id}`, "PATCH", {
      requestId: randomUUID(), expected: current, date: current.session_date,
      time: current.start_time.slice(0, 5), capacity, status: current.status,
      reason: "Edição concorrente por operadores distintos",
    }, index === 0 ? cookie : secondCookie)));
  assert.deepEqual(edits.map(result => result.status).sort(), [200, 409]);
  const editWinner = edits.findIndex(result => result.status === 200);
  current = await overview(id);
  const movedDate = testDate(2);
  assert.equal((await update(current, { date: movedDate })).status, 200);
  current = await overview(id);
  assert.equal(current.session_date, movedDate);

  // A cancelled, archived candidate does not occupy a spot but still blocks a move.
  const bookingId = randomUUID();
  expectData(await admin.from("bookings").insert({ id: bookingId, session_id: id,
    assessment_modality: "presencial", booking_type: "principal", company_name: "Empresa Fictícia",
    contact_name: "Responsável Fictício", contact_email: "ficticio@example.test",
    candidates_count: 1, public_token: randomUUID(), status: "confirmado", service_company: "lince",
  }), "booking fixture");
  expectData(await admin.from("booking_candidates").insert({ booking_id: bookingId,
    candidate_session_id: id, candidate_name: "Candidato Fictício", desired_role: "Teste",
    candidate_status: "cancelado", archived_at: new Date().toISOString(),
  }), "candidate fixture");
  current = await overview(id);
  assert.equal(current.occupied_spots, 0);
  assert.ok(current.linked_candidates > 0);
  const moved = await update(current, { date: testDate(3) });
  assert.equal(moved.status, 409);
  assert.match(moved.body.error, /remanejamento/i);
  assert.equal((await overview(id)).session_date, movedDate);
  assert.equal((await update(current, { status: "fechada" })).status, 200);
  current = await overview(id);
  assert.equal(current.linked_candidates, 1);
  const history = await api(`/api/admin/schedule/sessions/${id}/history`, "GET", undefined, cookie);
  assert.equal(history.status, 200);
  assert.ok(history.body.events.length >= 4);
  const concurrentEdit = history.body.events.find(event => event.reason === "Edição concorrente por operadores distintos");
  assert.equal(concurrentEdit?.operator_user_id,
    editWinner === 0 ? credentials.operatorId : secondSignIn.user.id);
  assert.ok(history.body.events.filter(event => event !== concurrentEdit)
    .every(event => event.operator_user_id === credentials.operatorId));
  assert.equal((await api(`/api/admin/schedule/sessions/${id}/history`)).status, 401);
  assert.equal((await api(`/api/admin/schedule/sessions/${id}/history`, "GET", undefined, viewerCookie)).status, 403);

  const manualDate = testDate(4);
  const manualTime = "17:10";
  for (let index = 0; index < 2; index++) {
    const manual = await api("/api/admin/bookings/create-manual", "POST", {
      company_name: "Empresa Fictícia", contact_name: "Responsável Fictício",
      contact_email: "avulso@example.test", demand: "avaliacao_psicologica",
      scheduled_date: manualDate, scheduled_time: manualTime,
      candidate_name: `Candidato Fictício ${index}`, desired_role: "Teste",
    }, cookie);
    assert.equal(manual.status, 200, JSON.stringify(manual.body));
  }
  const manualCreate = { ...create, requestId: randomUUID(), date: manualDate,
    time: manualTime, capacity: 1, status: "aberta" };
  const tooSmall = await api("/api/admin/schedule/sessions", "POST", manualCreate, cookie);
  assert.equal(tooSmall.status, 409);
  const withCapacity = await api("/api/admin/schedule/sessions", "POST",
    { ...manualCreate, requestId: randomUUID(), capacity: 2 }, cookie);
  assert.equal(withCapacity.status, 200, JSON.stringify(withCapacity.body));
  const occupied = await overview(withCapacity.body.sessionId);
  assert.equal(occupied.occupied_spots, 2);
  assert.equal(occupied.available_spots, 0);
  const reduce = await api(`/api/admin/schedule/sessions/${occupied.id}`, "PATCH", {
    requestId: randomUUID(), expected: occupied, date: occupied.session_date,
    time: occupied.start_time.slice(0, 5), capacity: 1,
    status: occupied.status, reason: "Teste de capacidade",
  }, cookie);
  assert.equal(reduce.status, 409);
  assert.equal((await overview(occupied.id)).capacity, 2);
  const manualHistory = await api(`/api/admin/schedule/sessions/${occupied.id}/history`, "GET", undefined, cookie);
  assert.equal(manualHistory.body.events[0].affected_candidates, 2);
  assert.equal(manualHistory.body.events[0].affected_bookings, 2);

  const conflictDate = testDate(5);
  const conflictTime = "16:10";
  const conflictCreate = await api("/api/admin/schedule/sessions", "POST", {
    ...create, requestId: randomUUID(), date: conflictDate,
    time: conflictTime, capacity: 2, status: "aberta",
  }, cookie);
  assert.equal(conflictCreate.status, 200);
  const conflictSession = await overview(conflictCreate.body.sessionId);
  const [reduced, booked] = await Promise.all([
    api(`/api/admin/schedule/sessions/${conflictSession.id}`, "PATCH", {
      requestId: randomUUID(), expected: conflictSession, date: conflictDate,
      time: conflictTime, capacity: 1, status: "aberta", reason: "Teste de concorrência",
    }, cookie),
    publicBooking(conflictSession.id, 2),
  ]);
  assert.notEqual(reduced.status === 200 && booked.status === 200, true,
    "redução e reserva de duas vagas não podem vencer simultaneamente");
  const afterRace = await overview(conflictSession.id);
  assert.ok(afterRace.occupied_spots <= afterRace.capacity);
  assert.ok(afterRace.available_spots >= 0);

  const closeCreate = await api("/api/admin/schedule/sessions", "POST", {
    ...create, requestId: randomUUID(), date: testDate(6), time: "19:45",
    capacity: 1, status: "aberta",
  }, cookie);
  assert.equal(closeCreate.status, 200);
  const closeSession = await overview(closeCreate.body.sessionId);
  const [closed, bookedBeforeClose] = await Promise.all([
    api(`/api/admin/schedule/sessions/${closeSession.id}`, "PATCH", {
      requestId: randomUUID(), expected: closeSession, date: closeSession.session_date,
      time: closeSession.start_time.slice(0, 5), capacity: 1,
      status: "fechada", reason: "Teste de fechamento",
    }, cookie),
    publicBooking(closeSession.id),
  ]);
  assert.ok([200, 409].includes(closed.status), JSON.stringify(closed.body));
  if (closed.status === 409) {
    const latest = await overview(closeSession.id);
    assert.equal((await api(`/api/admin/schedule/sessions/${closeSession.id}`, "PATCH", {
      requestId: randomUUID(), expected: latest, date: latest.session_date,
      time: latest.start_time.slice(0, 5), capacity: latest.capacity,
      status: "fechada", reason: "Teste de fechamento",
    }, cookie)).status, 200);
  }
  const afterClose = await overview(closeSession.id);
  assert.equal(afterClose.status, "fechada");
  assert.equal(afterClose.occupied_spots, bookedBeforeClose.status === 200 ? 1 : 0);
  assert.notEqual((await publicBooking(closeSession.id)).status, 200);

  const moveCreate = await api("/api/admin/schedule/sessions", "POST", {
    ...create, requestId: randomUUID(), date: testDate(7), time: "18:45",
    capacity: 1, status: "aberta",
  }, cookie);
  assert.equal(moveCreate.status, 200);
  const moveSession = await overview(moveCreate.body.sessionId);
  const [moveRace, bookRace] = await Promise.all([
    api(`/api/admin/schedule/sessions/${moveSession.id}`, "PATCH", {
      requestId: randomUUID(), expected: moveSession, date: testDate(8),
      time: "18:45", capacity: 1, status: "aberta", reason: "Teste de mudança",
    }, cookie),
    publicBooking(moveSession.id),
  ]);
  assert.notEqual(moveRace.status === 200 && bookRace.status === 200, true);
  const afterMoveRace = await overview(moveSession.id);
  assert.equal(afterMoveRace.session_date, bookRace.status === 200 ? moveSession.session_date : testDate(8));
  console.log("PASS: autorização, criação/edição concorrente, avulsos, capacidade, histórico e vínculo cancelado/arquivado");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
