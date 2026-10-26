import { NextResponse } from "next/server";
import { scheduleError, scheduleOperator, validSessionValues, validUuid } from "@/lib/scheduleAdminApi";
import { homologMailCaptureEnabled, processHomologScheduleNotifications } from "@/lib/scheduleHomologNotifications";
import { supabaseAdmin } from "@/lib/supabase";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  const { id } = await context.params;
  const body: unknown = await request.json().catch(() => null);
  if (!validUuid(id) || !body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Dados inválidos." }, { status: 400 });
  }
  const values = body as Record<string, unknown>;
  if (!validUuid(values.requestId) || !validSessionValues(values) ||
      typeof values.fingerprint !== "string" || !/^[0-9a-f]{32}$/i.test(values.fingerprint)) {
    return NextResponse.json({ error: "Dados do remanejamento inválidos." }, { status: 400 });
  }
  const { data, error } = await supabaseAdmin.rpc("admin_move_schedule_session", {
    p_request_id: values.requestId, p_operator_user_id: auth.userId, p_session_id: id,
    p_new_date: values.date as string, p_new_time: values.time as string,
    p_new_capacity: values.capacity as number, p_new_status: values.status as string,
    p_reason: (values.reason as string).trim(), p_preview_fingerprint: values.fingerprint,
  });
  if (error) return scheduleError(error.code);

  let notificationProcessing = null;
  if (homologMailCaptureEnabled()) {
    try {
      notificationProcessing = await processHomologScheduleNotifications();
    } catch (cause) {
      console.error("[schedule-homolog-capture]", cause);
    }
  }
  return NextResponse.json({ success: true, sessionId: data, notificationProcessing });
}
