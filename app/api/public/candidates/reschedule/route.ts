import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";

function errorResponse(message: string, status = 400) {
  return NextResponse.json({ error: message, success: false }, { status });
}

function getString(payload: Record<string, unknown>, key: string) {
  const value = payload[key];

  return typeof value === "string" ? value.trim() : "";
}

export async function POST(request: Request) {
  let payload: Record<string, unknown>;

  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse("Envie os dados em JSON.");
    }
    payload = body as Record<string, unknown>;
  } catch {
    return errorResponse("Envie os dados em JSON.");
  }

  const token = getString(payload, "token");
  const candidateId = getString(payload, "candidate_id");
  const newSessionId = getString(payload, "new_session_id");

  if (!token || !candidateId || !newSessionId) {
    return errorResponse("Informe o agendamento, o candidato e a nova data.");
  }

  const { data, error } = await supabaseAdmin.rpc("reschedule_public_candidate", {
    p_token: token,
    p_candidate_id: candidateId,
    p_new_session_id: newSessionId,
  });

  if (error) {
    switch (error.code) {
      case "22023":
      case "22P02":
        return errorResponse("Informe o agendamento, o candidato e a nova data.");
      case "P0002":
        return errorResponse("Agendamento não encontrado.", 404);
      case "P0006":
        return errorResponse("Candidato não encontrado neste agendamento.", 404);
      case "P0008":
        return errorResponse("A nova data não foi encontrada.", 404);
      case "P0003":
        return errorResponse("Avaliações online não possuem data presencial para reagendamento.", 409);
      case "P0012":
        return errorResponse("A nova data não está aberta para agendamento.", 409);
      case "P0013":
        return errorResponse("Não é possível reagendar para uma data passada.");
      case "P0001":
        return errorResponse("A nova data não possui vagas disponíveis.", 409);
      case "P0010":
        return errorResponse("Esta avaliação não pode mais ser reagendada.", 409);
      case "P0007":
      case "P0009":
      case "P0011":
        return errorResponse("Esta avaliação já foi atualizada. Recarregue a página.", 409);
      default:
        return errorResponse("Não foi possível reagendar a avaliação.", 500);
    }
  }

  if (data !== true) {
    return errorResponse("Não foi possível reagendar a avaliação.", 500);
  }

  return NextResponse.json({ success: true });
}
