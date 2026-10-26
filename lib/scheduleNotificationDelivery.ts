import "server-only";

import { getEmailConfig, getResendClient } from "@/lib/resend";
import {
  processScheduleNotifications,
  scheduleNotificationIdempotencyKey,
  type ScheduleNotification,
} from "@/lib/scheduleNotificationProcessor";
import { supabaseAdmin } from "@/lib/supabase";

export async function dispatchScheduleNotifications(limit = 10) {
  const resend = getResendClient();
  const { from } = getEmailConfig();
  if (!resend || !from) throw new Error("Resend não está configurado.");

  return processScheduleNotifications({
    async claim(count) {
      const { data, error } = await supabaseAdmin.rpc(
        "claim_schedule_notifications",
        { p_limit: count },
      );
      if (error) throw error;
      if (data?.some((item) => !item.lease_token)) {
        throw new Error("A reserva de notificação não retornou um lease válido.");
      }
      return (data ?? []) as ScheduleNotification[];
    },
    async send(item) {
      const { data, error } = await resend.emails.send(
        {
          from,
          to: [item.recipient_email],
          subject: item.email_subject,
          text: item.email_body,
        },
        { idempotencyKey: scheduleNotificationIdempotencyKey(item) },
      );
      if (error || !data?.id) throw new Error(error?.message ?? "Resend não confirmou o envio.");
      return data.id;
    },
    async finish(item, providerMessageId, errorMessage) {
      const { data, error } = await supabaseAdmin.rpc(
        "finish_schedule_notification",
        {
          p_id: item.id,
          p_lease_token: item.lease_token,
          p_provider_message_id: providerMessageId,
          p_error: errorMessage,
        },
      );
      if (error) throw error;
      return data;
    },
  }, limit);
}
