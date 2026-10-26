import assert from "node:assert/strict";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { createClient } from "@supabase/supabase-js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const expectedSha = "a5ca9b1d952b089d5ff2d9e1979714eca5de0f36";
const tempRoot = resolve(tmpdir());
const workspace = mkdtempSync(join(tempRoot, "lince-legacy-http-"));
const legacy = join(workspace, "legacy");
const local = join(workspace, "local");
const projectId = `lince_legacy_${process.pid}_${Date.now()}`;
let apiPort;
let dbPort;
let shadowPort;
let mailPort;
let appPort;
const migrations = [
  "202610130001_schedule_configuration_foundation.sql",
  "202610130002_integrate_booking_slot_locks.sql",
  "20261014165450_schedule_configuration_admin.sql",
  "20261015144435_schedule_intelligent_rescheduling.sql",
  "202610190001_guard_admin_booking_status.sql",
];

function cleanEnvironment(overrides = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/(SUPABASE|RESEND|DATABASE|POSTGRES|PGPASSWORD|EMAIL|SECRET|TOKEN|PASSWORD|NEXT_PUBLIC|VERCEL)/i.test(key)));
  return { ...clean, ...overrides };
}

function command(exe, args, options = {}) {
  const result = spawnSync(exe, args, {
    encoding: "utf8", windowsHide: true, timeout: 600_000,
    maxBuffer: 16 * 1024 * 1024, env: cleanEnvironment(), ...options,
  });
  if (result.error || result.status !== 0) {
    const detail = `${result.stderr ?? ""}\n${result.stdout ?? ""}`
      .replace(/eyJ[A-Za-z0-9_.-]+/g, "[JWT]")
      .slice(-1200);
    throw new Error(`${exe} ${args[0]} falhou (${result.status}): ${result.error?.message ?? detail}`);
  }
  return result.stdout.trim();
}

function localCli(action, options = {}) {
  return command("cmd.exe", ["/d", "/s", "/c",
    `npx.cmd --yes supabase@2.120.0 ${action} --yes`],
  { cwd: local, ...options });
}

function keyAfter(days) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo",
    year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function ensure(result, label) {
  assert.equal(result.error, null, `${label}: ${result.error?.message ?? "unknown"}`);
  return result.data;
}

async function portIsFree(port) {
  return new Promise(resolvePort => {
    const server = createServer();
    server.once("error", () => resolvePort(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolvePort(true)));
  });
}

async function choosePorts() {
  for (let i = 0; i < 40; i++) {
    const base = 56000 + randomInt(300) * 10;
    if ((await Promise.all([base, base + 1, base + 2, base + 3, base + 9]
      .map(portIsFree))).every(Boolean)) return base;
  }
  throw new Error("Nenhum conjunto de portas locais disponivel");
}

async function post(base, path, payload, cookie = "") {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: {
    "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}),
  }, body: JSON.stringify(payload) });
  const body = await response.json().catch(() => ({}));
  return { response, body };
}

let app;
let started = false;
try {
  const portBase = await choosePorts();
  apiPort = portBase;
  dbPort = portBase + 1;
  shadowPort = portBase + 2;
  mailPort = portBase + 3;
  appPort = portBase + 9;
  assert.equal(command("git", ["rev-parse", "--verify", `${expectedSha}^{commit}`],
    { cwd: root }), expectedSha);
  mkdirSync(legacy);
  mkdirSync(join(local, "supabase", "migrations"), { recursive: true });
  const tar = join(workspace, "commit.tar");
  command("git", ["archive", "--format=tar", "-o", tar, expectedSha], { cwd: root });
  command("tar", ["-xf", tar, "-C", legacy]);
  assert.equal(existsSync(join(legacy, ".env.local")), false);
  assert.equal(existsSync(join(legacy, ".env")), false);
  symlinkSync(join(root, "node_modules"), join(legacy, "node_modules"), "junction");
  console.log(`PASS: commit ${expectedSha} extraido em diretório temporario, sem .env`);

  const config = `project_id = "${projectId}"
[api]
port = ${apiPort}
schemas = ["public", "graphql_public"]
[db]
port = ${dbPort}
shadow_port = ${shadowPort}
major_version = 17
[db.seed]
enabled = false
[auth]
site_url = "http://127.0.0.1:${appPort}"
[auth.email]
enable_confirmations = false
[local_smtp]
enabled = true
port = ${mailPort}
[studio]
enabled = false
[analytics]
enabled = false
[realtime]
enabled = false
[storage]
enabled = false
[edge_runtime]
enabled = false
`;
  writeFileSync(join(local, "supabase", "config.toml"), config);
  copyFileSync(join(root, "schema-reference", "production-public-schema-2026-10-13.sql"),
    join(local, "supabase", "migrations", "202610120001_production_public_baseline.sql"));
  for (const name of migrations) copyFileSync(join(root, "supabase", "migrations", name),
    join(local, "supabase", "migrations", name));
  assert.equal(existsSync(join(local, "supabase", ".temp", "linked-project.json")), false);
  started = true;
  localCli("start --exclude realtime,storage-api,imgproxy,studio,postgres-meta,edge-runtime,logflare,vector,supavisor");
  const status = JSON.parse(localCli("status --output json"));
  assert.equal(status.API_URL, `http://127.0.0.1:${apiPort}`);
  const db = new URL(status.DB_URL);
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.port, String(dbPort));
  assert.ok(!status.API_URL.includes("rijlhgwdlngdhqemiwrx"));
  const admin = createClient(status.API_URL, status.SERVICE_ROLE_KEY);
  const operatorEmail = `ensaio-${randomUUID()}@lincehumanizacao.com`;
  const operatorPassword = `${randomBytes(24).toString("base64url")}A1!`;
  const operator = ensure(await admin.auth.admin.createUser({ email: operatorEmail,
    password: operatorPassword, email_confirm: true }), "operador ficticio");
  assert.ok(operator.user?.id);
  console.log("PASS: Supabase descartavel em loopback, cinco migrations e Auth ficticio");

  const runtimeEnv = cleanEnvironment({
    NEXT_PUBLIC_SUPABASE_URL: status.API_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: status.ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
    NEXT_PUBLIC_APP_URL: `http://127.0.0.1:${appPort}`,
  });
  const nextCli = join(legacy, "node_modules", "next", "dist", "bin", "next");
  // Webpack permits the isolated checkout to reuse read-only dependencies via a junction.
  command(process.execPath, [nextCli, "build", "--webpack"], { cwd: legacy, env: runtimeEnv });
  const base = `http://127.0.0.1:${appPort}`;
  app = spawn(process.execPath, [nextCli, "start", "-p", String(appPort), "-H", "127.0.0.1"],
    { cwd: legacy, env: runtimeEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let appLog = "";
  app.stdout.on("data", chunk => { appLog = (appLog + chunk.toString()).slice(-4000); });
  app.stderr.on("data", chunk => { appLog = (appLog + chunk.toString()).slice(-4000); });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (app.exitCode !== null) throw new Error(`App antiga encerrou antes do HTTP: ${appLog}`);
    try {
      if ((await fetch(base)).status === 200) { ready = true; break; }
    } catch { /* Startup */ }
    await delay(500);
  }
  assert.ok(ready, `Timeout iniciando app antiga: ${appLog}`);
  console.log("PASS: build e HTTP da app antiga isolada no commit informado");

  const date = keyAfter(2);
  const nextDate = keyAfter(3);
  const sourceId = randomUUID();
  const destinationId = randomUUID();
  ensure(await admin.from("test_room_sessions").insert([
    { id: sourceId, session_date: date, start_time: "08:30", capacity: 4, status: "aberta" },
    { id: destinationId, session_date: nextDate, start_time: "13:30", capacity: 4, status: "aberta" },
  ]), "sessoes ficticias");
  const availability = await fetch(`${base}/agendamento/sala-testes?empresa=lince`);
  const availabilityHtml = await availability.text();
  assert.equal(availability.status, 200);
  assert.ok(availabilityHtml.includes(sourceId), "sessao ficticia deve aparecer na disponibilidade");
  console.log("PASS: disponibilidade HTML da versao antiga usa view migrada");

  const company = "Empresa Inteiramente Ficticia";
  const contact = `contato-${randomUUID()}@example.test`;
  const publicBooking = await post(base, "/api/bookings", {
    assessment_modality: "presencial", session_id: sourceId, company_name: company,
    contact_name: "Contato Teste", contact_email: contact, service_company: "lince",
    candidates: [{ candidate_name: "Candidato Teste", desired_role: "Analista" }],
  });
  assert.equal(publicBooking.response.status, 200, JSON.stringify(publicBooking.body));
  assert.ok(publicBooking.body.success);
  const bookingId = publicBooking.body.booking_id;
  const token = publicBooking.body.public_token;
  const candidate = ensure(await admin.from("booking_candidates").select("id,candidate_session_id")
    .eq("booking_id", bookingId).single(), "candidato principal");
  assert.equal(candidate.candidate_session_id, sourceId);
  console.log("PASS: reserva publica HTTP e vinculo individual no schema migrado");

  const statusPage = await fetch(`${base}/status/${token}`);
  assert.equal(statusPage.status, 200);
  assert.ok((await statusPage.text()).includes(company));
  const move = await post(base, "/api/public/candidates/reschedule", {
    token, candidate_id: candidate.id, new_session_id: destinationId,
  });
  assert.equal(move.response.status, 200, JSON.stringify(move.body));
  assert.equal(ensure(await admin.from("booking_candidates").select("candidate_session_id")
    .eq("id", candidate.id).single(), "candidato reagendado").candidate_session_id,
  destinationId);
  console.log("PASS: consulta de status e reagendamento HTTP legados");

  const login = await post(base, "/api/login", { email: operatorEmail, password: operatorPassword });
  assert.equal(login.response.status, 200, JSON.stringify(login.body));
  const cookie = login.response.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
  assert.ok(cookie.includes("lince_admin_access_token="));
  const adminPage = await fetch(`${base}/admin?empresa=lince`, { headers: { Cookie: cookie } });
  const detailPage = await fetch(`${base}/admin/agendamentos/${bookingId}`, { headers: { Cookie: cookie } });
  assert.equal(adminPage.status, 200);
  assert.equal(detailPage.status, 200);
  assert.ok((await detailPage.text()).includes(company));
  console.log("PASS: login, painel e detalhe administrativos HTTP");

  const manual = await post(base, "/api/admin/bookings/create-manual", {
    company_name: company, contact_name: "Contato Teste", contact_email: contact,
    demand: "avaliacao_psicologica", scheduled_date: nextDate, scheduled_time: "10:00",
    candidate_name: "Candidato Avulso", desired_role: "Analista",
  }, cookie);
  assert.equal(manual.response.status, 200, JSON.stringify(manual.body));
  assert.ok(manual.body.booking_id);
  assert.equal(ensure(await admin.from("test_room_sessions").select("id")
    .eq("session_date", nextDate).eq("start_time", "10:00"),
  "avulso sem sessao").length, 0);
  console.log("PASS: agendamento avulso HTTP nao cria sessao publica");

  const online = await post(base, "/api/bookings", {
    assessment_modality: "online", company_name: company, contact_name: "Contato Teste",
    contact_email: contact, service_company: "lince",
    candidates: [{ candidate_name: "Candidato Online", candidate_phone: "11999999999",
      desired_role: "Analista" }],
  });
  assert.equal(online.response.status, 200, JSON.stringify(online.body));
  const updated = await post(base, "/api/update-status", {
    booking_id: online.body.booking_id, new_status: "cancelado", note: "Teste isolado",
  }, cookie);
  assert.equal(updated.response.status, 200, JSON.stringify(updated.body));
  assert.equal(ensure(await admin.from("bookings").select("status")
    .eq("id", online.body.booking_id).single(), "status online").status, "cancelado");
  const history = ensure(await admin.from("status_history").select("new_status")
    .eq("booking_id", online.body.booking_id).eq("new_status", "cancelado"),
  "historico de status");
  assert.ok(history.length > 0);
  console.log("PASS: agendamento online e update-status legados HTTP com historico");

  const unauthenticated = await post(base, "/api/update-status", {
    booking_id: online.body.booking_id, new_status: "confirmado", note: "Teste sem login",
  });
  assert.equal(unauthenticated.response.status, 200,
    "comportamento legado conhecido: update-status permite escrita sem login");
  console.log("RISCO CONFIRMADO: rota legada update-status aceita escrita sem login ate o deploy seguro");
} finally {
  if (app && app.exitCode === null) app.kill();
  if (started) {
    try { localCli(`stop --project-id ${projectId} --no-backup`); }
    catch { console.error(`ATENCAO: limpeza local pendente para ${projectId}`); }
  }
  const safe = isAbsolute(workspace) && workspace.startsWith(`${tempRoot}${sep}`)
    && workspace !== tempRoot && workspace.startsWith(join(tempRoot, "lince-legacy-http-"));
  if (safe) {
    const junction = join(legacy, "node_modules");
    if (existsSync(junction)) {
      assert.ok(lstatSync(junction).isSymbolicLink());
      assert.equal(realpathSync(junction), realpathSync(join(root, "node_modules")));
      unlinkSync(junction);
    }
    rmSync(workspace, { recursive: true, force: true });
  }
}
