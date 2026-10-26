import { NextResponse } from "next/server";
import { scheduleOperator } from "@/lib/scheduleAdminApi";
import { homologMailCaptureEnabled, processHomologScheduleNotifications } from "@/lib/scheduleHomologNotifications";

export async function POST() {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  if (!homologMailCaptureEnabled()) {
    return NextResponse.json({ error: "Processamento local indisponível." }, { status: 404 });
  }
  try {
    const result = await processHomologScheduleNotifications();
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    console.error("[schedule-homolog-process]", error);
    return NextResponse.json({ error: "Não foi possível processar as notificações." }, { status: 500 });
  }
}
