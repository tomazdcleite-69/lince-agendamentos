import { NextResponse } from "next/server";
import { scheduleError, scheduleOperator, validSessionValues, validUuid } from "@/lib/scheduleAdminApi";
import { supabaseAdmin } from "@/lib/supabase";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  const { id } = await context.params;
  const body: unknown = await request.json().catch(() => null);
  if (!validUuid(id) || !body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Dados inválidos." }, { status: 400 });
  }
  const values = body as Record<string, unknown>;
  const expected = values.expected;
  if (!validUuid(values.requestId) || !validSessionValues(values) ||
      !expected || typeof expected !== "object" || Array.isArray(expected)) {
    return NextResponse.json({ error: "Dados da sessão inválidos." }, { status: 400 });
  }
  const old = expected as Record<string, unknown>;
  if (typeof old.session_date !== "string" || typeof old.start_time !== "string" ||
      typeof old.status !== "string" ||
      !["capacity", "occupied_spots", "linked_bookings", "linked_candidates"].every(
        (field) => typeof old[field] === "number" && Number.isInteger(old[field]) && (old[field] as number) >= 0)) {
    return NextResponse.json({ error: "Estado anterior inválido." }, { status: 400 });
  }
  const { data, error } = await supabaseAdmin.rpc("admin_update_schedule_session", {
    p_request_id: values.requestId, p_operator_user_id: auth.userId,
    p_session_id: id, p_expected_date: old.session_date,
    p_expected_time: old.start_time, p_expected_capacity: old.capacity as number,
    p_expected_status: old.status, p_expected_occupied: old.occupied_spots as number,
    p_expected_linked_bookings: old.linked_bookings as number,
    p_expected_linked_candidates: old.linked_candidates as number,
    p_new_date: values.date as string, p_new_time: values.time as string,
    p_new_capacity: values.capacity as number, p_new_status: values.status as string,
    p_reason: (values.reason as string).trim(),
  });
  if (error) return scheduleError(error.code, values.capacity as number, old.occupied_spots as number);
  return NextResponse.json({ success: true, sessionId: data });
}
