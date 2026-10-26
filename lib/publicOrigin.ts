import "server-only";
import { resolvePublicEnvironment, validatePublicOrigin } from "@/lib/publicOriginPolicy";

export function getPublicOrigin(): string {
  return validatePublicOrigin(
    process.env.LINCE_PUBLIC_ORIGIN,
    resolvePublicEnvironment(
      process.env.LINCE_PUBLIC_ENV,
      process.env.NODE_ENV,
      process.env.VERCEL_ENV,
    ),
  );
}
