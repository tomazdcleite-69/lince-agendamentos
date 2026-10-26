import "server-only";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import type { User } from "@supabase/supabase-js";
import { isAllowedAdminId } from "@/lib/adminPolicy";
import { supabaseAuth } from "@/lib/supabase";
import { isScheduleAdminUser } from "@/lib/scheduleAdminPolicy";

export const ADMIN_ACCESS_TOKEN_COOKIE = "lince_admin_access_token";
export const ADMIN_REFRESH_TOKEN_COOKIE = "lince_admin_refresh_token";

export function isAuthorizedAdminUser(user: User): boolean {
  return isAllowedAdminId(user.id, process.env.LINCE_ADMIN_USER_IDS);
}

export async function getCurrentUser(): Promise<User | null> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get(ADMIN_ACCESS_TOKEN_COOKIE)?.value;

  if (!accessToken) {
    return null;
  }

  const { data, error } = await supabaseAuth.auth.getUser(accessToken);

  if (error || !data.user) {
    return null;
  }

  return data.user;
}

export async function requireAdminUser(returnTo = "/admin") {
  const user = await getCurrentUser();

  if (!user) {
    redirect(`/login?redirectTo=${encodeURIComponent(returnTo)}`);
  }

  if (!isAuthorizedAdminUser(user)) {
    redirect("/login?unauthorized=1");
  }

  return user;
}

export async function getAdminAccess() {
  const user = await getCurrentUser();
  if (!user) {
    return { user: null, response: NextResponse.json({ error: "Não autenticado." }, { status: 401 }) };
  }
  if (!isAuthorizedAdminUser(user)) {
    return { user: null, response: NextResponse.json({ error: "Acesso administrativo não autorizado." }, { status: 403 }) };
  }
  return { user, response: null };
}

export async function getScheduleAdminUser(): Promise<User | null> {
  const user = await getCurrentUser();
  return user &&
    isAuthorizedAdminUser(user) &&
    isScheduleAdminUser(user.id, process.env.LINCE_SCHEDULE_ADMIN_USER_IDS)
    ? user
    : null;
}
