import { NextResponse } from "next/server";
import { scheduleNotificationWorkerAccess } from "@/lib/scheduleNotificationAuthorization";
import { dispatchScheduleNotifications } from "@/lib/scheduleNotificationDelivery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const access = scheduleNotificationWorkerAccess(
    request.headers.get("authorization"),
    process.env.LINCE_SCHEDULE_NOTIFICATION_AUTOMATION_ENABLED,
    process.env.VERCEL_ENV,
    process.env.CRON_SECRET,
  );
  if (access !== 200) {
    return NextResponse.json({ error: "Processamento indisponível." }, { status: access });
  }

  try {
    const result = await dispatchScheduleNotifications();
    const status = result.failed || result.unacknowledged ? 503 : 200;
    return NextResponse.json({ success: status === 200, ...result }, { status });
  } catch (error) {
    console.error("[schedule-notifications] Processamento falhou.", error);
    return NextResponse.json({ error: "Não foi possível processar notificações." }, { status: 500 });
  }
}
