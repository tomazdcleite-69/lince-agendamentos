import { NextResponse } from "next/server";
import { scheduleError, scheduleOperator, validSessionValues, validUuid } from "@/lib/scheduleAdminApi";
import { supabaseAdmin } from "@/lib/supabase";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  const { id } = await context.params;
  const body: unknown = await request.json().catch(() => null);
  if (!validUuid(id) || !body || typeof body !== "object" || Array.isArray(body) ||
      !validSessionValues(body as Record<string, unknown>)) {
    return NextResponse.json({ error: "Dados da prévia inválidos." }, { status: 400 });
  }
  const values = body as Record<string, unknown>;
  const { data, error } = await supabaseAdmin.rpc("admin_preview_schedule_move", {
    p_session_id: id, p_new_date: values.date as string,
    p_new_time: values.time as string, p_new_capacity: values.capacity as number,
    p_new_status: values.status as string,
  });
  if (error) return scheduleError(error.code);
  return NextResponse.json({ preview: data }, { headers: { "Cache-Control": "no-store" } });
}
