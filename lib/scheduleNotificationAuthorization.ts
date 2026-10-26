import { timingSafeEqual } from "node:crypto";

export function scheduleNotificationWorkerAccess(
  authorization: string | null,
  enabled: string | undefined,
  vercelEnvironment: string | undefined,
  secret: string | undefined,
): 200 | 401 | 404 | 503 {
  if (enabled !== "true" || vercelEnvironment !== "production") return 404;
  if (!secret || secret.length < 32) return 503;

  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(authorization ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? 200 : 401;
}
