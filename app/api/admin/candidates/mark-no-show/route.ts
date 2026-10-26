import { NextResponse } from "next/server";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getAdminAccess } from "@/lib/auth";
import { resolveCandidateSchedule, type CandidateSchedule } from "@/lib/candidateSchedule";
import { buildCandidateNoShowEmail } from "@/lib/emailTemplates";
import { getEmailConfig, getResendClient } from "@/lib/resend";
import { getPublicOrigin } from "@/lib/publicOrigin";
import { homologMailCaptureEnabled } from "@/lib/scheduleHomologNotifications";
import { isBookingStatusAdminUser } from "@/lib/scheduleAdminPolicy";
import { supabaseAdmin } from "@/lib/supabase";
import type { AssessmentModality, CandidateStatus } from "@/types";

export const runtime = "nodejs";

type NoShowBooking = {
  booking_type: string | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  assessment_modality: AssessmentModality;
  company_name: string;
  contact_email: string;
  id: string;
  session_id: string | null;
};

type NoShowCandidate = {
  bookings: NoShowBooking | NoShowBooking[] | null;
  archived_at: string | null;
  candidate_status: CandidateStatus;
  candidate_name: string;
  candidate_session_id: string | null;
  id: string;
  desired_role: string;
  no_show_notified_at: string | null;
};

function errorResponse(message: string, status = 400) {
  return NextResponse.json({ error: message, success: false }, { status });
}

function getString(payload: Record<string, unknown>, key: string) {
  const value = payload[key];

  return typeof value === "string" ? value.trim() : "";
}

function normalizeEmailError(error: unknown) {
  if (error instanceof Error) {
    return {
      message: error.message,
      name: error.name,
    };
  }

  if (error && typeof error === "object") {
    const value = error as Record<string, unknown>;

    return {
      message: typeof value.message === "string" ? value.message : undefined,
      name: typeof value.name === "string" ? value.name : undefined,
      statusCode:
        typeof value.statusCode === "number" ? value.statusCode : undefined,
    };
  }

  return {
    message: "Erro desconhecido ao enviar e-mail.",
  };
}

function getRelatedBooking(candidate: NoShowCandidate) {
  return Array.isArray(candidate.bookings)
    ? candidate.bookings[0]
    : candidate.bookings;
}

async function setNotificationTimestamp(
  candidateId: string,
  timestamp: string,
) {
  const { error } = await supabaseAdmin
    .from("booking_candidates")
    .update({
      no_show_notified_at: timestamp,
    })
    .eq("id", candidateId);

  return error;
}

export async function POST(request: Request) {
  const access = await getAdminAccess();
  if (access.response) return access.response;
  const user = access.user!;

  if (!isBookingStatusAdminUser(user.id,
    process.env.LINCE_BOOKING_STATUS_ADMIN_USER_IDS,
    process.env.LINCE_SCHEDULE_ADMIN_USER_IDS)) {
    return errorResponse("Sem permissão para registrar não comparecimento.", 403);
  }

  let appUrl: string;
  try {
    appUrl = getPublicOrigin();
  } catch {
    return errorResponse("Configuração de links indisponível. Tente novamente mais tarde.", 503);
  }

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

  const { data, error } = await supabaseAdmin
    .from("booking_candidates")
    .select(
      "id, archived_at, candidate_status, candidate_session_id, candidate_name, desired_role, no_show_notified_at, bookings(id, session_id, company_name, contact_email, assessment_modality, booking_type, scheduled_date, scheduled_time)",
    )
    .eq("id", candidateId)
    .maybeSingle();

  const candidate = data as unknown as NoShowCandidate | null;

  if (error || !candidate) {
    return errorResponse("Candidato não encontrado.", 404);
  }

  const booking = getRelatedBooking(candidate);

  if (!booking) {
    return errorResponse("Agendamento vinculado não encontrado.", 404);
  }

  if (candidate.candidate_status !== "confirmado" || candidate.archived_at) {
    return errorResponse(
      "Apenas candidatos confirmados podem ser marcados como ausentes.",
      409,
    );
  }

  let session: CandidateSchedule | null;
  try {
    session = await resolveCandidateSchedule(candidate.candidate_session_id, booking, async (id) => {
      const { data: found, error: sessionError } = await supabaseAdmin.from("test_room_sessions")
        .select("session_date, start_time").eq("id", id).maybeSingle();
      if (sessionError) throw sessionError;
      return found;
    });
  } catch {
    return errorResponse("Não foi possível consultar a sessão do candidato.", 500);
  }

  let statusUpdate = supabaseAdmin
    .from("booking_candidates")
    .update({
      candidate_status: "nao_compareceu",
    })
    .eq("id", candidateId)
    .eq("candidate_status", "confirmado")
    .is("archived_at", null);
  statusUpdate = candidate.candidate_session_id
    ? statusUpdate.eq("candidate_session_id", candidate.candidate_session_id)
    : statusUpdate.is("candidate_session_id", null);
  const { data: updatedCandidate, error: statusError } = await statusUpdate
    .select("id").maybeSingle();

  if (statusError) {
    return errorResponse("Não foi possível atualizar o status.", 500);
  }
  if (!updatedCandidate) {
    return errorResponse("O candidato foi alterado. Atualize a página e tente novamente.", 409);
  }

  if (candidate.no_show_notified_at) {
    return NextResponse.json({
      already_notified: true,
      success: true,
    });
  }

  const localCapture = homologMailCaptureEnabled();
  const { from } = getEmailConfig();
  const resend = localCapture ? null : getResendClient();

  if (!localCapture && (!from || !resend)) {
    console.error("[email] Configuração de e-mail incompleta.", {
      hasEmailFrom: Boolean(from),
      hasResendApiKey: Boolean(process.env.RESEND_API_KEY),
      messageType: "nao_compareceu",
    });

    return NextResponse.json({
      email_warning:
        "Status atualizado, mas o e-mail não foi enviado por configuração incompleta.",
      success: true,
    });
  }

  const noShowEmail = buildCandidateNoShowEmail({
    appUrl,
    assessmentModality: booking.assessment_modality,
    candidateName: candidate.candidate_name,
    companyName: booking.company_name,
    desiredRole: candidate.desired_role,
    sessionDate: session?.session_date ?? null,
    startTime: session?.start_time ?? null,
  });

  try {
    if (localCapture) {
      const directory = resolve(process.cwd(), "homolog", ".mail-capture");
      await mkdir(directory, { recursive: true });
      try {
        await writeFile(resolve(directory, `no-show-${candidate.id}.json`), JSON.stringify({
          candidateId: candidate.id, to: booking.contact_email,
          subject: noShowEmail.subject, html: noShowEmail.html,
        }, null, 2), { encoding: "utf8", flag: "wx" });
      } catch (captureError) {
        if (!(captureError && typeof captureError === "object" && "code" in captureError && captureError.code === "EEXIST")) {
          throw captureError;
        }
      }
    } else if (from && resend) {
      const result = await resend.emails.send({
        from, html: noShowEmail.html, subject: noShowEmail.subject,
        to: booking.contact_email,
      });
      if (result.error) {
        console.error("[email] Falha retornada pelo Resend.", {
          error: normalizeEmailError(result.error), messageType: "nao_compareceu",
        });
        return NextResponse.json({
          email_warning: "Status atualizado, mas houve falha no envio do e-mail.", success: true,
        });
      }
    }
  } catch (emailError) {
    console.error("[email] Erro ao enviar e-mail.", {
      error: normalizeEmailError(emailError),
      messageType: "nao_compareceu",
    });

    return NextResponse.json({
      email_warning: "Status atualizado, mas houve falha no envio do e-mail.",
      success: true,
    });
  }

  const notificationTimestamp = new Date().toISOString();
  const timestampError = await setNotificationTimestamp(
    candidateId,
    notificationTimestamp,
  );

  if (timestampError) {
    return NextResponse.json({
      email_warning:
        "Cliente notificado, mas não foi possível registrar a data da notificação.",
      success: true,
    });
  }

  return NextResponse.json({
    no_show_notified_at: notificationTimestamp,
    success: true,
  });
}
