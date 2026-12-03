import { NextResponse } from "next/server";
import { scheduleError, scheduleOperator } from "@/lib/scheduleAdminApi";
import { supabaseAdmin } from "@/lib/supabase";
import type { Json, ScheduleWeeklyPresetRule } from "@/types";

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function GET() {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;

  const [state, rules, exceptions, preview] = await Promise.all([
    supabaseAdmin.from("schedule_weekly_preset_state").select("*").eq("id", true).single(),
    supabaseAdmin.from("schedule_weekly_preset_slots").select("*").order("weekday").order("start_time"),
    supabaseAdmin.from("schedule_weekly_preset_exceptions").select("excluded_date, reason").order("excluded_date"),
    supabaseAdmin.rpc("admin_preview_schedule_weekly_preset"),
  ]);
  if (state.error || rules.error || exceptions.error || preview.error || !state.data || !preview.data) {
    console.error("[schedule-preset] Falha na consulta.", state.error?.code, rules.error?.code,
      exceptions.error?.code, preview.error?.code);
    return NextResponse.json({ error: "Não foi possível consultar o preset semanal." }, { status: 500 });
  }
  return NextResponse.json({ state: state.data,
    rules: (rules.data ?? []).map(rule => ({ weekday: rule.weekday,
      time: rule.start_time.slice(0, 5), capacity: rule.capacity, status: rule.status })),
    exceptions: (exceptions.data ?? []).map(item => ({ date: item.excluded_date, reason: item.reason })),
    preview: preview.data });
}

export async function PUT(request: Request) {
  const auth = await scheduleOperator();
  if (auth.error) return auth.error;
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Preset inválido." }, { status: 400 });
  }
  const values = body as Record<string, unknown>;
  const rules = values.rules;
  if (!Number.isSafeInteger(values.expectedRevision) || (values.expectedRevision as number) < 0 ||
    !Number.isInteger(values.horizonWeeks) || (values.horizonWeeks as number) < 1 ||
    (values.horizonWeeks as number) > 12 || !Array.isArray(rules) ||
    rules.length < 1 || rules.length > 28 || !rules.every(isRule) ||
    new Set(rules.map(rule => `${rule.weekday}|${rule.time}`)).size !== rules.length) {
    return NextResponse.json({ error: "Verifique os dias, horários e capacidades do preset." }, { status: 400 });
  }
  const { data, error } = await supabaseAdmin.rpc("admin_save_schedule_weekly_preset", {
    p_operator_user_id: auth.userId, p_expected_revision: values.expectedRevision as number,
    p_horizon_weeks: values.horizonWeeks as number, p_rules: rules as Json,
  });
  if (error) return scheduleError(error.code);
  return NextResponse.json({ success: true, revision: data, enabled: false });
}

function isRule(value: unknown): value is ScheduleWeeklyPresetRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rule = value as Record<string, unknown>;
  return Number.isInteger(rule.weekday) && (rule.weekday as number) >= 1 &&
    (rule.weekday as number) <= 7 && typeof rule.time === "string" && TIME.test(rule.time) &&
    Number.isInteger(rule.capacity) && (rule.capacity as number) >= 1 &&
    (rule.capacity as number) <= 10000 && (rule.status === "aberta" || rule.status === "fechada");
}
