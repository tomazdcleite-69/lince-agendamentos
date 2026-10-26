import assert from "node:assert/strict";
import test from "node:test";
import { countLabel, notificationProcessingFeedback, notificationStateLabel } from "../lib/scheduleAdminLabels";

test("pluraliza candidatos e agendamentos", () => {
  assert.equal(countLabel(1, "candidato", "candidatos"), "1 candidato");
  assert.equal(countLabel(2, "candidato", "candidatos"), "2 candidatos");
  assert.equal(countLabel(1, "agendamento", "agendamentos"), "1 agendamento");
  assert.equal(countLabel(2, "agendamento", "agendamentos"), "2 agendamentos");
});

test("traduz estados internos sem confundir captura local com e-mail", () => {
  assert.equal(notificationStateLabel("none", true), "Sem notificações");
  assert.equal(notificationStateLabel("pending", true), "Pendente");
  assert.equal(notificationStateLabel("retry", true), "Nova tentativa pendente");
  assert.equal(notificationStateLabel("manual_review", true), "Revisão manual necessária");
  assert.equal(notificationStateLabel("delivered", true), "Capturado localmente");
  assert.equal(notificationStateLabel("delivered", false), "Aceito pelo provedor de e-mail");
});

test("informa quando não há notificações pendentes", () => {
  assert.deepEqual(notificationProcessingFeedback({ claimed: 0, delivered: 0, failed: 0, unacknowledged: 0 }), {
    message: "Nenhuma notificação pendente de processamento.", tone: "neutral",
  });
});

test("informa a quantidade capturada localmente quando tudo é confirmado", () => {
  assert.deepEqual(notificationProcessingFeedback({ claimed: 1, delivered: 1, failed: 0, unacknowledged: 0 }), {
    message: "1 notificação processada e capturada localmente com confirmação.", tone: "success",
  });
  assert.deepEqual(notificationProcessingFeedback({ claimed: 3, delivered: 3, failed: 0, unacknowledged: 0 }), {
    message: "3 notificações processadas e capturadas localmente com confirmação.", tone: "success",
  });
});

test("falhas e notificações sem confirmação nunca aparecem como sucesso", () => {
  const failure = notificationProcessingFeedback({ claimed: 3, delivered: 2, failed: 1, unacknowledged: 0 });
  assert.equal(failure.tone, "warning");
  assert.match(failure.message, /2 notificações capturadas localmente/);
  assert.match(failure.message, /1 falha registrada/);

  const unacknowledged = notificationProcessingFeedback({ claimed: 2, delivered: 1, failed: 0, unacknowledged: 1 });
  assert.equal(unacknowledged.tone, "warning");
  assert.match(unacknowledged.message, /1 notificação sem confirmação/);

  assert.equal(notificationProcessingFeedback({ claimed: 0, delivered: 0, failed: 1, unacknowledged: 0 }).tone, "warning");
});
