import { NextResponse } from "next/server";
import { scheduleError, scheduleOperator, validUuid } from "@/lib/scheduleAdminApi";
import { supabaseAdmin } from "@/lib/supabase";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  const { id } = await context.params;
  if (!validUuid(id)) return NextResponse.json({ error: "Sessão inválida." }, { status: 400 });
  const { data, error } = await supabaseAdmin.from("schedule_change_events")
    .select("*").or(`source_session_id.eq.${id},destination_session_id.eq.${id}`)
    .order("created_at", { ascending: false }).limit(100);
  if (error) return scheduleError(error.code);
  return NextResponse.json({ events: data });
}
