import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nextEnv from "@next/env";
import { createClient } from "@supabase/supabase-js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workspace = resolve(root, "homolog");
const operatorFile = resolve(workspace, ".local-operator.json");
const productionRef = "rijlhgwdlngdhqemiwrx";
const expectedApi = "http://127.0.0.1:54321";
const expectedDbPort = "54322";
const cli = "npx.cmd --yes supabase@2.120.0";
const adminMigration = "20261014165450_schedule_configuration_admin.sql";
const moveMigration = "20261015144435_schedule_intelligent_rescheduling.sql";
const statusMigration = "202610190001_guard_admin_booking_status.sql";

function fail(message) {
  throw new Error(message);
}

function assertWorkspace() {
  if (!existsSync(resolve(workspace, "supabase", "config.toml"))) {
    fail("Workspace homolog ausente. Nao execute o Supabase no projeto principal.");
  }
  if (existsSync(resolve(workspace, "supabase", ".temp", "linked-project.json"))) {
    fail("Workspace Supabase vinculado a um projeto remoto. Operacao bloqueada.");
  }
}

function runCli(command) {
  assertWorkspace();
  if (process.platform !== "win32") fail("Launcher homolog requer Windows.");
  const result = spawnSync("cmd.exe", ["/d", "/s", "/c", `${cli} ${command}`], {
    cwd: workspace,
    encoding: "utf8",
    windowsHide: true,
    timeout: 600_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    fail(`Supabase local falhou em '${command}'. Verifique Docker e o workspace homolog.`);
  }
  return result.stdout;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function assertMigrationCopies() {
  for (const [source, copy] of [
    ["schema-reference/production-public-schema-2026-10-13.sql", "homolog/supabase/migrations/202610120001_production_public_baseline.sql"],
    ["supabase/migrations/202610130001_schedule_configuration_foundation.sql", "homolog/supabase/migrations/202610130001_schedule_configuration_foundation.sql"],
    ["supabase/migrations/202610130002_integrate_booking_slot_locks.sql", "homolog/supabase/migrations/202610130002_integrate_booking_slot_locks.sql"],
    [`supabase/migrations/${adminMigration}`, `homolog/supabase/migrations/${adminMigration}`],
    [`supabase/migrations/${moveMigration}`, `homolog/supabase/migrations/${moveMigration}`],
    [`supabase/migrations/${statusMigration}`, `homolog/supabase/migrations/${statusMigration}`],
  ]) {
    if (!existsSync(resolve(root, source)) || !existsSync(resolve(root, copy)) ||
      sha256(resolve(root, source)) !== sha256(resolve(root, copy))) {
      fail(`Copia de migration ausente ou desatualizada: ${copy}`);
    }
  }
}

function syncAdminMigration() {
  assertWorkspace();
  const source = resolve(root, "supabase", "migrations", adminMigration);
  const destination = resolve(workspace, "supabase", "migrations", adminMigration);
  if (!existsSync(source)) fail("Migration administrativa original ausente.");
  copyFileSync(source, destination);
  const moveSource = resolve(root, "supabase", "migrations", moveMigration);
  const moveDestination = resolve(workspace, "supabase", "migrations", moveMigration);
  if (!existsSync(moveSource)) fail("Migration de remanejamento original ausente.");
  copyFileSync(moveSource, moveDestination);
  const statusSource = resolve(root, "supabase", "migrations", statusMigration);
  const statusDestination = resolve(workspace, "supabase", "migrations", statusMigration);
  if (!existsSync(statusSource)) fail("Migration de status original ausente.");
  copyFileSync(statusSource, statusDestination);
  assertMigrationCopies();
}

function localStatus() {
  const status = JSON.parse(runCli("status --output json"));
  if (status.API_URL !== expectedApi ||
      status.API_URL.includes(productionRef) ||
      !status.ANON_KEY || !status.SERVICE_ROLE_KEY) {
    fail("Supabase local indisponivel ou configuracao insegura.");
  }
  const db = new URL(status.DB_URL);
  if (db.hostname !== "127.0.0.1" || db.port !== expectedDbPort) {
    fail("Banco de homolog nao aponta para loopback local.");
  }
  return status;
}

function assertNoProductionCredentials(status) {
  const envPath = resolve(root, ".env.local");
  if (!existsSync(envPath)) return;
  const keys = [...readFileSync(envPath, "utf8").matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)]
    .map((match) => match[1]);
  const approved = new Set([
    "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY", "RESEND_API_KEY", "EMAIL_FROM",
    "LINCE_NOTIFICATION_EMAIL", "NEXT_PUBLIC_APP_URL",
    "LINCE_SCHEDULE_ADMIN_USER_IDS",
    "LINCE_BOOKING_STATUS_ADMIN_USER_IDS",
  ]);
  if (keys.some((key) => !approved.has(key))) {
    fail(".env.local possui novas variaveis; revise o isolamento antes de iniciar.");
  }
  const loaded = nextEnv.loadEnvConfig(root, true).combinedEnv;
  if (status.ANON_KEY === loaded.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      status.SERVICE_ROLE_KEY === loaded.SUPABASE_SERVICE_ROLE_KEY) {
    fail("Credenciais locais coincidem com as de producao. Inicio bloqueado.");
  }
}

function safeNextEnv(status, operatorIds) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/(SUPABASE|RESEND|DATABASE|POSTGRES|PGPASSWORD|EMAIL|SECRET|TOKEN|PASSWORD|NODE_OPTIONS)/i.test(key)));
  return {
    ...env,
    NEXT_PUBLIC_SUPABASE_URL: status.API_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: status.ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
    NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000",
    LINCE_PUBLIC_ENV: "local",
    LINCE_PUBLIC_ORIGIN: "http://127.0.0.1:3000",
    LINCE_ADMIN_USER_IDS: operatorIds.join(","),
    LINCE_SCHEDULE_ADMIN_USER_IDS: operatorIds.join(","),
    LINCE_BOOKING_STATUS_ADMIN_USER_IDS: operatorIds.join(","),
    LINCE_SCHEDULE_CONFIGURATION_ENABLED: "true",
    LINCE_SCHEDULE_HOMOLOG_EMAIL_CAPTURE: "true",
    LINCE_SCHEDULE_NOTIFICATION_AUTOMATION_ENABLED: "false",
    RESEND_API_KEY: "",
    EMAIL_FROM: "homolog@example.test",
    LINCE_NOTIFICATION_EMAIL: "homolog@example.test",
  };
}

async function ensureUser(admin, email, password) {
  const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (error) fail("Falha ao listar usuarios do Auth local.");
  const existing = data.users.find((user) => user.email === email);
  const result = existing
    ? await admin.auth.admin.updateUserById(existing.id, { password, email_confirm: true })
    : await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (result.error || !result.data.user) fail("Falha ao criar operador no Auth local.");
  return result.data.user.id;
}

async function seedAuth() {
  const status = localStatus();
  assertNoProductionCredentials(status);
  const admin = createClient(status.API_URL, status.SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const operatorEmail = "homolog-operador-20261013@lincehumanizacao.com";
  const secondOperatorEmail = "homolog-operador-2@example.test";
  const viewerEmail = "naoautorizado@homolog.invalid";
  const operatorPassword = randomBytes(24).toString("base64url");
  const secondOperatorPassword = randomBytes(24).toString("base64url");
  const viewerPassword = randomBytes(24).toString("base64url");
  const operatorId = await ensureUser(admin, operatorEmail, operatorPassword);
  const secondOperatorId = await ensureUser(admin, secondOperatorEmail, secondOperatorPassword);
  const viewerId = await ensureUser(admin, viewerEmail, viewerPassword);
  if (new Set([operatorId, secondOperatorId, viewerId]).size !== 3) {
    fail("Identidades ficticias locais coincidem.");
  }
  writeFileSync(operatorFile, JSON.stringify({
    operatorEmail, operatorPassword, operatorId,
    secondOperatorEmail, secondOperatorPassword, secondOperatorId,
    viewerEmail, viewerPassword, viewerId,
  }, null, 2), { encoding: "utf8", mode: 0o600 });
  console.log("Tres usuarios ficticios criados somente no Auth local.");
  console.log("Credenciais locais salvas em homolog/.local-operator.json (ignorado pelo Git).");
}

async function runNext(mode) {
  assertMigrationCopies();
  const status = localStatus();
  assertNoProductionCredentials(status);
  if (!existsSync(operatorFile)) fail("Execute npm.cmd run homolog:seed-auth antes de iniciar.");
  const operator = JSON.parse(readFileSync(operatorFile, "utf8"));
  if (!operator.operatorId || !operator.secondOperatorId ||
      operator.operatorEmail !== "homolog-operador-20261013@lincehumanizacao.com") {
    fail("Operador ficticio local ausente ou invalido.");
  }
  const health = await fetch(`${status.API_URL}/auth/v1/health`, { signal: AbortSignal.timeout(5000) });
  if (!health.ok) fail("Supabase Auth local nao respondeu.");
  const env = safeNextEnv(status, [operator.operatorId, operator.secondOperatorId]);
  const prior = process.env;
  process.env = env;
  try {
    nextEnv.loadEnvConfig(root, true);
    if (process.env.NEXT_PUBLIC_SUPABASE_URL !== expectedApi ||
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY !== status.ANON_KEY ||
        process.env.SUPABASE_SERVICE_ROLE_KEY !== status.SERVICE_ROLE_KEY ||
        process.env.RESEND_API_KEY !== "" ||
        process.env.LINCE_PUBLIC_ENV !== "local" ||
        process.env.LINCE_PUBLIC_ORIGIN !== "http://127.0.0.1:3000" ||
        process.env.LINCE_ADMIN_USER_IDS !== env.LINCE_ADMIN_USER_IDS ||
        process.env.LINCE_SCHEDULE_CONFIGURATION_ENABLED !== "true" ||
        process.env.LINCE_SCHEDULE_HOMOLOG_EMAIL_CAPTURE !== "true" ||
        process.env.LINCE_SCHEDULE_NOTIFICATION_AUTOMATION_ENABLED !== "false") {
      fail("Next.js carregaria variaveis inseguras do .env.local.");
    }
  } finally {
    process.env = prior;
  }
  console.log(mode === "dev"
    ? "Supabase local verificado; Resend desativado. Iniciando http://localhost:3000"
    : "Supabase local verificado; Resend desativado. Executando build isolado.");
  const next = resolve(root, "node_modules", "next", "dist", "bin", "next");
  const executable = mode === "dev" ? process.execPath : "cmd.exe";
  const args = mode === "dev" ? [next, "dev", "-p", "3000", "-H", "127.0.0.1"] : ["/d", "/s", "/c", "npm.cmd run build"];
  const child = spawn(executable, args, {
    cwd: root, env, stdio: "inherit", windowsHide: true,
  });
  child.on("exit", (code) => { process.exitCode = code ?? 1; });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
}

async function main() {
  const command = process.argv[2];
  if (command === "start") {
    syncAdminMigration();
    assertMigrationCopies();
    runCli("start --exclude realtime,storage-api,imgproxy,edge-runtime,logflare,vector,supavisor");
    const status = localStatus();
    console.log(`Supabase local: ${status.API_URL} (Studio: ${status.STUDIO_URL})`);
  } else if (command === "stop") {
    runCli("stop");
    console.log("Supabase homolog local parado.");
  } else if (command === "seed-auth") {
    await seedAuth();
  } else if (command === "sync-migrations") {
    syncAdminMigration();
    console.log("Migrations administrativas sincronizadas no workspace local.");
  } else if (command === "dev") {
    await runNext("dev");
  } else if (command === "build") {
    await runNext("build");
  } else {
    fail("Use start, stop, seed-auth, dev ou build.");
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
