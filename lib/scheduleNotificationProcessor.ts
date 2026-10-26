export type ScheduleNotification = {
  id: string;
  event_id: string;
  booking_id: string;
  recipient_email: string;
  company_name: string;
  email_subject: string;
  email_body: string;
  old_date: string;
  old_time: string;
  new_date: string;
  new_time: string;
  lease_token: string;
};

export type ScheduleNotificationDependencies = {
  claim: (limit: number) => Promise<ScheduleNotification[]>;
  send: (item: ScheduleNotification) => Promise<string>;
  finish: (
    item: ScheduleNotification,
    providerMessageId: string | null,
    error: string | null,
  ) => Promise<boolean>;
};

export function scheduleNotificationIdempotencyKey(item: Pick<ScheduleNotification, "id">) {
  return `schedule-change/${item.id}`;
}

export async function processScheduleNotifications(
  dependencies: ScheduleNotificationDependencies,
  limit = 10,
) {
  const items = await dependencies.claim(limit);
  let delivered = 0;
  let failed = 0;
  let unacknowledged = 0;

  for (const item of items) {
    let providerMessageId: string;
    try {
      providerMessageId = await dependencies.send(item);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Falha no envio.";
      try {
        if (await dependencies.finish(item, null, message)) failed++;
        else unacknowledged++;
      } catch {
        unacknowledged++;
      }
      continue;
    }
    try {
      if (await dependencies.finish(item, providerMessageId, null)) delivered++;
      else unacknowledged++;
    } catch {
      unacknowledged++;
    }
  }

  return { claimed: items.length, delivered, failed, unacknowledged };
}
