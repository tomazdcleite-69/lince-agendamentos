export function countLabel(count: number, singular: string, plural: string) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function notificationStateLabel(state: string, localCaptureEnabled: boolean) {
  switch (state) {
    case "none": return "Sem notificações";
    case "pending": return "Pendente";
    case "processing": return "Em processamento";
    case "retry": return "Nova tentativa pendente";
    case "manual_review": return "Revisão manual necessária";
    case "delivered": return localCaptureEnabled ? "Capturado localmente" : "Aceito pelo provedor de e-mail";
    default: return "Estado desconhecido";
  }
}

export type NotificationProcessingResult = {
  claimed: number;
  delivered: number;
  failed: number;
  unacknowledged: number;
};

export function notificationProcessingFeedback(result: NotificationProcessingResult) {
  const { claimed, delivered, failed, unacknowledged } = result;
  if (claimed === 0 && delivered === 0 && failed === 0 && unacknowledged === 0) {
    return { message: "Nenhuma notificação pendente de processamento.", tone: "neutral" as const };
  }
  if (failed > 0 || unacknowledged > 0 || delivered !== claimed) {
    const parts = [
      delivered > 0 && `${countLabel(delivered, "notificação capturada", "notificações capturadas")} localmente`,
      failed > 0 && countLabel(failed, "falha registrada", "falhas registradas"),
      unacknowledged > 0 && `${countLabel(unacknowledged, "notificação", "notificações")} sem confirmação`,
    ].filter(Boolean);
    return {
      message: `${countLabel(claimed, "notificação encontrada", "notificações encontradas")}: ${parts.join("; ") || "resultado não confirmado"}.`,
      tone: "warning" as const,
    };
  }
  return {
    message: `${countLabel(delivered, "notificação processada", "notificações processadas")} e capturada${delivered === 1 ? "" : "s"} localmente com confirmação.`,
    tone: "success" as const,
  };
}
