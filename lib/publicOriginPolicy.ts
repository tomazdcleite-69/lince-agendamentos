const productionHost = "lince-agendamentos.vercel.app";

export type PublicEnvironment = "production" | "local";

export function resolvePublicEnvironment(
  configured: string | undefined,
  nodeEnvironment: string | undefined,
  vercelEnvironment: string | undefined,
): PublicEnvironment {
  const environment = configured ?? (nodeEnvironment === "production" ? "production" : "local");

  if (!["production", "local"].includes(environment) ||
      (vercelEnvironment && vercelEnvironment !== "production") ||
      (vercelEnvironment === "production" && environment !== "production")) {
    throw new Error("Ambiente de links públicos inválido.");
  }

  return environment as PublicEnvironment;
}

export function validatePublicOrigin(configured: string | undefined, environment: PublicEnvironment): string {
  const value = configured ?? (environment === "local" ? "http://localhost:3000" : undefined);
  if (!value) throw new Error("LINCE_PUBLIC_ORIGIN não foi configurada.");

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("LINCE_PUBLIC_ORIGIN inválida.");
  }

  const isLoopback = ["localhost", "127.0.0.1"].includes(url.hostname);
  const validOrigin = environment === "production"
    ? url.protocol === "https:" && url.hostname === productionHost && !url.port
    : ["http:", "https:"].includes(url.protocol) && isLoopback;

  if (!validOrigin || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("LINCE_PUBLIC_ORIGIN não é uma origem permitida.");
  }

  return url.origin;
}
