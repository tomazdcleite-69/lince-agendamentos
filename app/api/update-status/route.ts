import { NextResponse } from "next/server";
import { getAdminAccess } from "@/lib/auth";
import { isBookingStatusAdminUser } from "@/lib/scheduleAdminPolicy";
import { supabaseAdmin } from "@/lib/supabase";
import { BOOKING_STATUSES, type BookingStatus } from "@/types";

export const runtime = "nodejs";

const validStatuses = new Set<string>(BOOKING_STATUSES);

function getString(payload: Record<string, unknown>, key: string) {
  const value = payload[key];

  return typeof value === "string" ? value.trim() : "";
}

function errorResponse(message: string, status = 400) {
  return NextResponse.json({ error: message, success: false }, { status });
}

export async function POST(request: Request) {
  const access = await getAdminAccess();
  if (access.response) return access.response;
  const user = access.user!;

  if (!isBookingStatusAdminUser(user.id,
    process.env.LINCE_BOOKING_STATUS_ADMIN_USER_IDS,
    process.env.LINCE_SCHEDULE_ADMIN_USER_IDS)) {
    return errorResponse("Sem permissão para atualizar o status.", 403);
  }

  let payload: Record<string, unknown>;

  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return errorResponse("Envie os dados de atualização em JSON.");
  }

  const bookingId = getString(payload, "booking_id");
  const newStatus = getString(payload, "new_status") as BookingStatus;
  const note = getString(payload, "note");

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bookingId)) {
    return errorResponse("Informe o agendamento que será atualizado.");
  }

  if (!validStatuses.has(newStatus)) {
    return errorResponse("Informe um status válido.");
  }

  const { data, error } = await supabaseAdmin.rpc("admin_set_booking_status", {
    p_booking_id: bookingId,
    p_new_status: newStatus,
    p_note: note,
    p_operator_user_id: user.id,
  });

  if (error?.code === "P0002") return errorResponse("Agendamento não encontrado.", 404);
  if (error?.code === "P0001") return errorResponse("A sessão não possui vagas suficientes.", 409);
  if (error?.code === "P0005") return errorResponse("O agendamento mudou. Atualize a página e tente novamente.", 409);
  if (error) return errorResponse("Não foi possível atualizar o status.", 500);

  const result = Array.isArray(data) ? data[0] : null;
  if (!result) return errorResponse("Não foi possível confirmar a atualização.", 500);

  return NextResponse.json({
    new_status: result.new_status,
    old_status: result.old_status,
    success: true,
  });
}
