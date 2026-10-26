import { NextResponse } from "next/server";
import { isDateKey } from "@/lib/bookingOperations";
import { getTodayInSaoPauloDateKey } from "@/lib/scheduleGrid";
import { scheduleError, scheduleOperator, validSessionValues, validUuid } from "@/lib/scheduleAdminApi";
import { supabaseAdmin } from "@/lib/supabase";

export async function GET(request: Request) {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  const url = new URL(request.url);
  const from = url.searchParams.get("from") ?? getTodayInSaoPauloDateKey();
  const to = url.searchParams.get("to") ?? "9999-12-31";
  const status = url.searchParams.get("status") ?? "all";
  if (!isDateKey(from) || !isDateKey(to) || from > to ||
    !["all", "aberta", "fechada"].includes(status)) {
    return NextResponse.json({ error: "Filtros inválidos." }, { status: 400 });
  }
  let query = supabaseAdmin.from("schedule_admin_session_overview")
    .select("*").gte("session_date", from).lte("session_date", to)
    .order("session_date").order("start_time").limit(500);
  if (status !== "all") query = query.eq("status", status);
  const { data, error } = await query;
  if (error) return scheduleError(error.code);
  return NextResponse.json({ sessions: data });
}

export async function POST(request: Request) {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Envie os dados em JSON." }, { status: 400 });
  }
  const values = body as Record<string, unknown>;
  if (!validUuid(values.requestId) || !validSessionValues(values)) {
    return NextResponse.json({ error: "Dados da sessão inválidos." }, { status: 400 });
  }
  const { data, error } = await supabaseAdmin.rpc("admin_create_schedule_session", {
    p_request_id: values.requestId, p_operator_user_id: auth.userId,
    p_date: values.date as string, p_time: values.time as string,
    p_capacity: values.capacity as number, p_status: values.status as string,
    p_reason: (values.reason as string).trim(),
  });
  if (error) return scheduleError(error.code, values.capacity as number);
  return NextResponse.json({ success: true, sessionId: data });
}
