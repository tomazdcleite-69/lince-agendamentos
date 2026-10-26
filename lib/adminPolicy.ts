const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isAllowedAdminId(userId: string, configured: string | undefined): boolean {
  if (!configured || !uuidPattern.test(userId)) return false;
  const ids = configured.split(",").map((id) => id.trim().toLowerCase());
  return ids.length > 0 && ids.every((id) => uuidPattern.test(id)) &&
    ids.includes(userId.toLowerCase());
}
