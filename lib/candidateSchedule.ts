export type CandidateSchedule = { session_date: string; start_time: string };

type BookingSchedule = {
  assessment_modality: "presencial" | "online";
  booking_type: string | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  session_id: string | null;
};

export async function resolveCandidateSchedule(
  candidateSessionId: string | null,
  booking: BookingSchedule,
  loadSession: (id: string) => Promise<CandidateSchedule | null>,
): Promise<CandidateSchedule | null> {
  if (booking.assessment_modality === "online") return null;

  const sessionId = candidateSessionId ??
    (booking.booking_type === "avulso" ? null : booking.session_id);
  if (sessionId) {
    const session = await loadSession(sessionId);
    if (!session) throw new Error("Sessão efetiva não encontrada.");
    return session;
  }
  if (booking.booking_type === "avulso" && booking.scheduled_date && booking.scheduled_time) {
    return { session_date: booking.scheduled_date, start_time: booking.scheduled_time };
  }
  return null;
}
