import "server-only";

import { getScheduleAdminUser } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabase";

export async function listScheduleAlerts() {
  if (!(await getScheduleAdminUser())) throw new Error("Não autorizado.");
  const { data, error } = await supabaseAdmin
    .from("schedule_internal_alert_overview")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data;
}

export async function markScheduleAlertRead(alertId: string) {
  const user = await getScheduleAdminUser();
  if (!user) throw new Error("Não autorizado.");
  const { data, error } = await supabaseAdmin
    .from("schedule_internal_alerts")
    .update({ read_at: new Date().toISOString(), read_by: user.id })
    .eq("id", alertId)
    .is("read_at", null)
    .select("id")
    .maybeSingle();
  if (error) throw error;
  return Boolean(data);
}
