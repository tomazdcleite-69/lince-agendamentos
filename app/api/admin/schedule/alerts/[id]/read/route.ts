import { NextResponse } from "next/server";
import { scheduleOperator, validUuid } from "@/lib/scheduleAdminApi";
import { markScheduleAlertRead } from "@/lib/scheduleAlerts";

export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  const { id } = await context.params;
  if (!validUuid(id)) return NextResponse.json({ error: "Alerta inválido." }, { status: 400 });
  try {
    const changed = await markScheduleAlertRead(id);
    return NextResponse.json({ success: true, changed });
  } catch (error) {
    console.error("[schedule-alert-read]", error);
    return NextResponse.json({ error: "Não foi possível marcar o alerta." }, { status: 500 });
  }
}
