import { NextResponse } from "next/server";
import { scheduleOperator } from "@/lib/scheduleAdminApi";
import { listScheduleAlerts } from "@/lib/scheduleAlerts";

export async function GET() {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  try {
    const alerts = await listScheduleAlerts();
    return NextResponse.json({ alerts }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[schedule-alerts]", error);
    return NextResponse.json({ error: "Alertas indisponíveis." }, { status: 500 });
  }
}
