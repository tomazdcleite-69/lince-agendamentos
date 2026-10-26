const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isScheduleAdminUser(
  userId: string | null | undefined,
  configuredIds: string | undefined,
): boolean {
  if (!userId || !UUID_PATTERN.test(userId) || !configuredIds?.trim()) return false;

  const ids = configuredIds.split(",").map((id) => id.trim().toLowerCase());
  if (ids.some((id) => !UUID_PATTERN.test(id))) return false;

  return ids.includes(userId.toLowerCase());
}

export function isBookingStatusAdminUser(
  userId: string | null | undefined,
  bookingStatusIds: string | undefined,
  scheduleAdminIds: string | undefined,
): boolean {
  return isScheduleAdminUser(userId, bookingStatusIds ?? scheduleAdminIds);
}
