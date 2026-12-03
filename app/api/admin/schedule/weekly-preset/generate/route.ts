import { NextResponse } from "next/server";
import { isDateKey } from "@/lib/bookingOperations";
import { scheduleError, scheduleOperator } from "@/lib/scheduleAdminApi";
import { supabaseAdmin } from "@/lib/supabase";

export async function POST(request: Request) {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Prévia inválida." }, { status: 400 });
  }
  const values = body as Record<string, unknown>;
  if (!Number.isSafeInteger(values.expectedRevision) || (values.expectedRevision as number) < 0 ||
    typeof values.expectedToday !== "string" || !isDateKey(values.expectedToday)) {
    return NextResponse.json({ error: "Atualize a prévia antes de gerar." }, { status: 400 });
  }
  const { data, error } = await supabaseAdmin.rpc("admin_generate_schedule_weekly_preset", {
    p_operator_user_id: auth.userId, p_expected_revision: values.expectedRevision as number,
    p_expected_today: values.expectedToday, p_activate: true,
  });
  if (error) return scheduleError(error.code);
  return NextResponse.json({ success: true, ...data });
}
