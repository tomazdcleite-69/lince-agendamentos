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
const credentials = JSON.parse(readFileSync(resolve(workspace, ".local-operator.json"), "utf8"));
const auth = createClient(status.API_URL, status.ANON_KEY);
const viewerSignIn = await auth.auth.signInWithPassword({
  email: credentials.viewerEmail, password: credentials.viewerPassword,
});
assert.equal(viewerSignIn.error, null);
const viewerCookie = `lince_admin_access_token=${viewerSignIn.data.session.access_token}`;
const app = "http://127.0.0.1:3000";
const id = randomUUID();

async function call(path, method, body, cookie = "") {
  const response = await fetch(app + path, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  return response;
}

const protectedRoutes = [
  ["POST", "/api/update-status", { booking_id: id, new_status: "cancelado" }],
  ["POST", "/api/admin/bookings/delete", { booking_id: id }],
  ["POST", "/api/admin/bookings/create-manual", {}],
  ["POST", "/api/admin/bookings/update-demand", { booking_id: id, demand: "avaliacao_psicologica" }],
  ["POST", "/api/admin/candidates/mark-completed", { candidate_id: id }],
  ["POST", "/api/admin/candidates/mark-no-show", { candidate_id: id }],
  ["POST", "/api/admin/candidates/update-notes", { candidate_id: id, admin_notes: "denied" }],
  ["GET", "/api/admin/reports/export?week=2099-01-01", null],
  ["POST", "/api/admin/reports/archive-week", { receipt: "invalid" }],
  ["GET", "/api/admin/schedule/sessions", null],
  ["POST", "/api/admin/schedule/sessions", {}],
  ["GET", "/api/admin/schedule/alerts", null],
  ["POST", "/api/admin/schedule/notifications/process", {}],
];

const adminLogin = await call("/api/login", "POST", {
  email: credentials.operatorEmail, password: credentials.operatorPassword,
});
assert.equal(adminLogin.status, 200);
assert.match(adminLogin.headers.get("set-cookie") ?? "", /lince_admin_access_token/);
const adminCookie = adminLogin.headers.get("set-cookie").split(";")[0];
const viewerLogin = await call("/api/login", "POST", {
  email: credentials.viewerEmail, password: credentials.viewerPassword,
});
assert.equal(viewerLogin.status, 403);
assert.equal(viewerLogin.headers.get("set-cookie"), null);

for (const [method, path, body] of protectedRoutes) {
  assert.equal((await call(path, method, body)).status, 401, `${path}: sem login`);
  assert.equal((await call(path, method, body, viewerCookie)).status, 403, `${path}: sem permissão`);
}
for (const path of ["/admin", `/admin/agendamentos/${id}`, "/admin/exportar-relatorio", "/admin/configuracao-agenda"]) {
  const response = await call(path, "GET", null, viewerCookie);
  assert.equal(response.status, 307, `${path}: página protegida`);
  assert.match(response.headers.get("location") ?? "", /login/);
}
assert.equal((await call("/admin", "GET", null, adminCookie)).status, 200);
assert.equal((await call("/api/admin/schedule/alerts", "GET", null, adminCookie)).status, 200);
assert.equal((await call("/api/internal/schedule-notifications", "GET", null)).status, 404);
console.log("PASS: login, 401/403 antes de acesso privilegiado, páginas protegidas, operador válido e worker desativado.");
