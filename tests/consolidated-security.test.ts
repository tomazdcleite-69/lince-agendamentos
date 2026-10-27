import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isAllowedAdminId } from "../lib/adminPolicy";
import { resolvePublicEnvironment, validatePublicOrigin } from "../lib/publicOriginPolicy";
import { scheduleNotificationWorkerAccess } from "../lib/scheduleNotificationAuthorization";

test("admin UUID allowlist denies missing, malformed and unauthorized configuration", () => {
  const admin = randomUUID();
  const outsider = randomUUID();
  assert.equal(isAllowedAdminId(admin, admin), true);
  assert.equal(isAllowedAdminId(admin.toUpperCase(), ` ${admin.toUpperCase()} `), true);
  assert.equal(isAllowedAdminId(admin, undefined), false);
  assert.equal(isAllowedAdminId(outsider, admin), false);
  assert.equal(isAllowedAdminId(admin, `${admin},not-a-uuid`), false);
  assert.equal(isAllowedAdminId("not-a-uuid", admin), false);
});

test("canonical links require the production host in Vercel and loopback locally", () => {
  const production = "https://lince-agendamentos.vercel.app";
  assert.equal(resolvePublicEnvironment("production", "production", "production"), "production");
  assert.equal(validatePublicOrigin(production, "production"), production);
  assert.equal(validatePublicOrigin(undefined, "local"), "http://localhost:3000");
  assert.equal(validatePublicOrigin("http://127.0.0.1:3000", "local"), "http://127.0.0.1:3000");

  for (const value of [
    undefined,
    "http://lince-agendamentos.vercel.app",
    "https://evil.example",
    "https://lince-agendamentos.vercel.app.evil.example",
    "https://lince-agendamentos.vercel.app:444",
    "https://lince-agendamentos.vercel.app/status/token",
    "https://user:pass@lince-agendamentos.vercel.app",
    "https://lince-agendamentos.vercel.app/?next=evil",
  ]) assert.throws(() => validatePublicOrigin(value, "production"));
  assert.throws(() => validatePublicOrigin(production, "local"));
  assert.throws(() => validatePublicOrigin("http://127.0.0.1.evil.example", "local"));
  assert.throws(() => resolvePublicEnvironment("local", "production", "production"));
  assert.throws(() => resolvePublicEnvironment("production", "production", "preview"));
  assert.throws(() => resolvePublicEnvironment("staging", "production", undefined));
});

test("notification worker is disabled by default and requires a production bearer secret", () => {
  const secret = "local-test-only-0123456789abcdef0123456789";
  const header = `Bearer ${secret}`;
  assert.equal(scheduleNotificationWorkerAccess(header, undefined, "production", secret), 404);
  assert.equal(scheduleNotificationWorkerAccess(header, "true", "preview", secret), 404);
  assert.equal(scheduleNotificationWorkerAccess(header, "true", "production", undefined), 503);
  assert.equal(scheduleNotificationWorkerAccess(header, "true", "production", "short"), 503);
  assert.equal(scheduleNotificationWorkerAccess("Bearer 1234567890", "true", "production", "1234567890"), 503);
  assert.equal(scheduleNotificationWorkerAccess("Bearer 12345678901", "true", "production", "12345678901"), 200);
  assert.equal(scheduleNotificationWorkerAccess(null, "true", "production", "12345678901"), 401);
  assert.equal(scheduleNotificationWorkerAccess(null, "true", "production", secret), 401);
  assert.equal(scheduleNotificationWorkerAccess("Bearer wrong", "true", "production", secret), 401);
  assert.equal(scheduleNotificationWorkerAccess(header, "true", "production", secret), 200);
});
