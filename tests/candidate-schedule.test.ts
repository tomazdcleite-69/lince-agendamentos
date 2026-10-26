import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveCandidateSchedule } from "../lib/candidateSchedule";

const original = { session_date: "2099-11-17", start_time: "08:30:00" };
const individual = { session_date: "2099-11-18", start_time: "13:30:00" };
const sessions = new Map([["original", original], ["individual", individual]]);
const loadSession = async (id: string) => sessions.get(id) ?? null;
const principal = {
  assessment_modality: "presencial" as const,
  booking_type: "principal", session_id: "original",
  scheduled_date: null, scheduled_time: null,
};
const manual = {
  assessment_modality: "presencial" as const,
  booking_type: "avulso", session_id: null,
  scheduled_date: "2099-11-19", scheduled_time: "09:40:00",
};

async function capture(candidateName: string, candidateSessionId: string | null,
  booking: typeof principal | typeof manual) {
  const session = await resolveCandidateSchedule(candidateSessionId, booking, loadSession);
  return { to: "contato@example.test", candidateName,
    sessionDate: session?.session_date ?? null, startTime: session?.start_time ?? null, session };
}

test("local no-show captures use each candidate's effective session", async () => {
  const cases = [
    ["Sessão original", null, principal, original],
    ["Reagendado individualmente", "individual", principal, individual],
    ["Remanejado pelo admin", "individual", principal, individual],
    ["Avulso original", null, manual, { session_date: "2099-11-19", start_time: "09:40:00" }],
    ["Avulso remanejado", "individual", manual, individual],
  ] as const;

  for (const [name, candidateSessionId, booking, expected] of cases) {
    const captured = await capture(name, candidateSessionId, booking);
    assert.deepEqual(captured.session, expected, name);
    assert.equal(captured.to, "contato@example.test");
    assert.equal(captured.sessionDate, expected.session_date);
    assert.equal(captured.startTime, expected.start_time);
    assert.equal(captured.candidateName, name);
  }

  const first = await capture("Primeiro", null, principal);
  const second = await capture("Segundo", "individual", principal);
  assert.notEqual(first.session?.session_date, second.session?.session_date,
    "candidatos do mesmo booking podem ter horários diferentes");
  assert.equal(first.startTime, "08:30:00");
  assert.equal(second.startTime, "13:30:00");
});

test("online has no physical schedule and missing session prevents an incorrect email", async () => {
  assert.equal(await resolveCandidateSchedule(null, {
    ...principal, assessment_modality: "online",
  }, loadSession), null);
  await assert.rejects(resolveCandidateSchedule("missing", principal, loadSession),
    /Sessão efetiva não encontrada/);
});
