import { NextResponse } from "next/server";
import { getAdminAccess } from "@/lib/auth";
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
  const access = await getAdminAccess();
  if (access.response) return access.response;

  let payload: Record<string, unknown>;

  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return errorResponse("Envie os dados em JSON.");
  }

  const candidateId = getString(payload, "candidate_id");

  if (!candidateId) {
    return errorResponse("Informe o candidato.");
  }

  const { data: candidate, error: candidateError } = await supabaseAdmin
    .from("booking_candidates")
    .select("id, candidate_status, candidate_session_id, archived_at")
    .eq("id", candidateId)
    .maybeSingle();

  if (candidateError || !candidate) {
    return errorResponse("Candidato não encontrado.", 404);
  }

  if (candidate.candidate_status !== "confirmado" || candidate.archived_at) {
    return errorResponse(
      "Apenas candidatos confirmados podem ser marcados como realizados.",
      409,
    );
  }

  let statusUpdate = supabaseAdmin
    .from("booking_candidates")
    .update({
      candidate_status: "realizado",
    })
    .eq("id", candidateId)
    .eq("candidate_status", "confirmado")
    .is("archived_at", null);
  statusUpdate = candidate.candidate_session_id
    ? statusUpdate.eq("candidate_session_id", candidate.candidate_session_id)
    : statusUpdate.is("candidate_session_id", null);
  const { data: updatedCandidates, error } = await statusUpdate.select("id");

  if (error) {
    return errorResponse("Não foi possível marcar o candidato como realizado.", 500);
  }
  if (updatedCandidates?.length !== 1) {
    return errorResponse("O candidato foi alterado. Atualize a página e tente novamente.", 409);
  }

  return NextResponse.json({ success: true });
}
