import { NextResponse } from "next/server";
import { getAdminAccess } from "@/lib/auth";
import { isScheduleAdminUser } from "@/lib/scheduleAdminPolicy";
import { isDateKey } from "@/lib/bookingOperations";
import { getTodayInSaoPauloDateKey } from "@/lib/scheduleGrid";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

type ScheduleOperator =
  | { userId: string; error: null }
  | { userId: null; error: NextResponse };

export async function scheduleOperator(): Promise<ScheduleOperator> {
  if (process.env.LINCE_SCHEDULE_CONFIGURATION_ENABLED !== "true") {
    return { userId: null, error: NextResponse.json({ error: "Recurso indisponível." }, { status: 404 }) };
  }
  const access = await getAdminAccess();
  if (access.response) return { userId: null, error: access.response };
  const user = access.user!;
  if (!isScheduleAdminUser(user.id, process.env.LINCE_SCHEDULE_ADMIN_USER_IDS)) {
    return { userId: null, error: NextResponse.json({ error: "Operador não autorizado." }, { status: 403 }) };
  }
  return { userId: user.id, error: null };
}

export function validUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function validSessionValues(value: Record<string, unknown>) {
  return typeof value.date === "string" && isDateKey(value.date) &&
    (value.date as string) >= getTodayInSaoPauloDateKey() &&
    typeof value.time === "string" && TIME.test(value.time) &&
    typeof value.capacity === "number" && Number.isInteger(value.capacity) &&
    value.capacity > 0 && value.capacity <= 10000 &&
    (value.status === "aberta" || value.status === "fechada") &&
    typeof value.reason === "string" && value.reason.trim().length <= 1000;
}

export function scheduleError(code: string, capacity?: number, occupied?: number) {
  if (code === "P0204") return NextResponse.json({ error: "Esta sessão possui agendamentos vinculados. Use a prévia de remanejamento na Configuração de Agenda para alterar data ou horário." }, { status: 409 });
  if (code === "P0201") return NextResponse.json({ error: capacity !== undefined && occupied !== undefined && occupied > capacity
    ? `Não é possível reduzir a capacidade para ${capacity} vagas porque esta sessão possui ${occupied} vagas ocupadas.`
    : "A capacidade informada é menor que a ocupação atual. Atualize a lista e tente novamente." }, { status: 409 });
  if (code === "23505") return NextResponse.json({ error: "Já existe uma sessão nesta data e horário." }, { status: 409 });
  if (code === "P0202") return NextResponse.json({ error: "A sessão mudou desde a última atualização. Atualize a lista e tente novamente." }, { status: 409 });
  if (code === "P0205") return NextResponse.json({ error: "A prévia apresenta conflitos impeditivos. Atualize a prévia antes de confirmar." }, { status: 409 });
  if (code === "P0002") return NextResponse.json({ error: "Sessão não encontrada." }, { status: 404 });
  if (code === "22023") return NextResponse.json({ error: "Dados da sessão inválidos." }, { status: 400 });
  console.error("[schedule-admin]", code);
  return NextResponse.json({ error: "Não foi possível concluir a operação." }, { status: 500 });
}
