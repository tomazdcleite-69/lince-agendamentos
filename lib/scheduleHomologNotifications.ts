import "server-only";

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { processScheduleNotifications, type ScheduleNotification } from "@/lib/scheduleNotificationProcessor";
import { supabaseAdmin } from "@/lib/supabase";

const LOCAL_API = "http://127.0.0.1:54321";
const UUID = /^[0-9a-f-]{36}$/i;

export function homologMailCaptureEnabled() {
  return process.env.LINCE_SCHEDULE_HOMOLOG_EMAIL_CAPTURE === "true" &&
    process.env.NEXT_PUBLIC_SUPABASE_URL === LOCAL_API &&
    !process.env.RESEND_API_KEY;
}

export async function processHomologScheduleNotifications(limit = 10) {
  if (!homologMailCaptureEnabled()) throw new Error("Captura local de e-mail indisponível.");
  const directory = resolve(process.cwd(), "homolog", ".mail-capture");
  return processScheduleNotifications({
    async claim(count) {
      const { data, error } = await supabaseAdmin.rpc("claim_schedule_notifications", { p_limit: count });
      if (error) throw error;
      return (data ?? []) as ScheduleNotification[];
    },
    async send(item) {
      if (!UUID.test(item.id)) throw new Error("Notificação inválida.");
      await mkdir(directory, { recursive: true });
      try {
        await writeFile(resolve(directory, `${item.id}.json`), JSON.stringify({
          id: item.id, eventId: item.event_id, bookingId: item.booking_id,
          to: item.recipient_email, subject: item.email_subject, body: item.email_body,
        }, null, 2), { encoding: "utf8", flag: "wx" });
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "EEXIST")) throw error;
      }
      return `homolog-${item.id}`;
    },
    async finish(item, providerMessageId, errorMessage) {
      const { data, error } = await supabaseAdmin.rpc("finish_schedule_notification", {
        p_id: item.id, p_lease_token: item.lease_token,
        p_provider_message_id: providerMessageId, p_error: errorMessage,
      });
      if (error) throw error;
      return data === true;
    },
  }, limit);
}
