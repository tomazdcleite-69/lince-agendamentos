"use client";

import { useCallback, useEffect, useState } from "react";
import { Bell, CalendarPlus, History, Pencil, RefreshCw, X } from "lucide-react";
import type { ScheduleAdminSession, ScheduleChangeEvent, ScheduleInternalAlertOverviewRow, ScheduleMovePreview } from "@/types";
import { countLabel, notificationProcessingFeedback, notificationStateLabel } from "@/lib/scheduleAdminLabels";
import AdminWeeklyPreset from "@/components/AdminWeeklyPreset";

type Form = { date: string; time: string; capacity: number; status: "aberta" | "fechada"; reason: string };
type Editor = { mode: "create" | "edit"; session?: ScheduleAdminSession; form: Form; requestId: string };
type Confirmation = { editor: Editor; title: string; impact: string; movePreview?: ScheduleMovePreview };

const dateKey = (date: Date) => date.toISOString().slice(0, 10);
const today = () => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const part = (name: string) => parts.find(item => item.type === name)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
};
const dateLabel = (value: string) => value.split("-").reverse().join("/");
const timeLabel = (value: string) => value.slice(0, 5);
const weekday = (value: string) => new Intl.DateTimeFormat("pt-BR", { weekday: "long", timeZone: "UTC" })
  .format(new Date(`${value}T12:00:00Z`));
const button = "rounded-2xl px-4 py-2 text-sm font-bold shadow-[4px_4px_0_rgba(0,0,0,0.22)] disabled:cursor-not-allowed disabled:opacity-50";
const input = "w-full rounded-xl border border-[#c9afe4] bg-white px-3 py-2 text-slate-950 focus:outline-2 focus:outline-[#8b2be8]";

export default function AdminSchedulePage({ localNotificationProcessingEnabled }: { localNotificationProcessingEnabled: boolean }) {
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(() => {
    const end = new Date(`${today()}T12:00:00Z`); end.setUTCDate(end.getUTCDate() + 56); return dateKey(end);
  });
  const [status, setStatus] = useState("all");
  const [sessions, setSessions] = useState<ScheduleAdminSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [processingFeedback, setProcessingFeedback] = useState<{ message: string; tone: "neutral" | "warning" | "success" } | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [history, setHistory] = useState<{ session: ScheduleAdminSession; events: ScheduleChangeEvent[] } | null>(null);
  const [alerts, setAlerts] = useState<ScheduleInternalAlertOverviewRow[]>([]);
  const [showAlerts, setShowAlerts] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const params = new URLSearchParams({ from, to, status });
      const response = await fetch(`/api/admin/schedule/sessions?${params}`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Não foi possível consultar a agenda.");
      setSessions(result.sessions);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Falha de conexão."); }
    finally { setLoading(false); }
  }, [from, to, status]);

  useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  const refreshAlerts = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/schedule/alerts");
      if (response.ok) setAlerts((await response.json()).alerts ?? []);
    } catch { /* Agenda remains usable if alerts are temporarily unavailable. */ }
  }, []);
  useEffect(() => { const timer = window.setTimeout(() => void refreshAlerts(), 0); return () => window.clearTimeout(timer); }, [refreshAlerts]);

  const openCreate = () => {
    setNotice(""); setError("");
    setEditor({ mode: "create", form: { date: today(), time: "08:30", capacity: 15, status: "aberta", reason: "" }, requestId: crypto.randomUUID() });
  };
  const openEdit = (session: ScheduleAdminSession, newStatus?: "aberta" | "fechada") => {
    setNotice(""); setError("");
    setEditor({ mode: "edit", session,
      form: { date: session.session_date, time: timeLabel(session.start_time), capacity: session.capacity,
        status: newStatus ?? (session.status === "fechada" ? "fechada" : "aberta"), reason: "" },
      requestId: crypto.randomUUID() });
  };
  const prepare = async (current: Editor) => {
    const original = current.session;
    if (original && original.session_date === current.form.date &&
        timeLabel(original.start_time) === current.form.time && original.capacity === current.form.capacity &&
        original.status === current.form.status) {
      setError("Nenhuma alteração informada."); return;
    }
    const movingLinked = Boolean(original &&
      (original.session_date !== current.form.date || timeLabel(original.start_time) !== current.form.time) &&
      (original.linked_bookings > 0 || original.linked_candidates > 0));
    if (!movingLinked && current.form.capacity < (original?.occupied_spots ?? 0)) {
      setError(`Não é possível reduzir a capacidade para ${current.form.capacity} vagas porque esta sessão possui ${original?.occupied_spots} vagas ocupadas.`); return;
    }
    if (movingLinked && original) {
      setBusy(true); setError("");
      try {
        const response = await fetch(`/api/admin/schedule/sessions/${original.id}/move-preview`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(current.form),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error ?? "Não foi possível gerar a prévia.");
        setEditor(null);
        setConfirmation({ editor: current, title: "Confirmar remanejamento?",
          impact: `Somente candidatos confirmados e ativos serão remanejados. Registros históricos permanecerão no horário anterior. As notificações são registradas na transação e processadas após o commit.${localNotificationProcessingEnabled ? " Nesta homologação, os e-mails são capturados localmente." : ""}`,
          movePreview: result.preview });
      } catch (cause) { setError(cause instanceof Error ? cause.message : "Falha de conexão."); }
      finally { setBusy(false); }
      return;
    }
    const closing = original && original.status !== "fechada" && current.form.status === "fechada";
    setError("");
    setEditor(null);
    setConfirmation({ editor: current,
      title: closing ? "Fechar sessão?" : current.mode === "create" ? "Criar sessão?" : "Confirmar alteração?",
      impact: closing
        ? `Esta sessão possui ${countLabel(original.linked_candidates, "candidato vinculado", "candidatos vinculados")}. Ao fechar, novos agendamentos serão bloqueados, mas os agendamentos existentes serão preservados.`
        : current.mode === "edit" ? `${countLabel(original?.linked_candidates ?? 0, "candidato", "candidatos")} e ${countLabel(original?.linked_bookings ?? 0, "agendamento vinculado", "agendamentos vinculados")} serão preservados. Nenhum remanejamento ou e-mail será realizado.`
          : "A nova sessão será disponibilizada na agenda pública somente se estiver aberta." });
  };
  const save = async () => {
    if (!confirmation) return;
    const current = confirmation.editor;
    setBusy(true); setError("");
    try {
      const moving = Boolean(confirmation.movePreview);
      const url = current.mode === "create" ? "/api/admin/schedule/sessions"
        : `/api/admin/schedule/sessions/${current.session!.id}${moving ? "/move" : ""}`;
      const response = await fetch(url, { method: moving || current.mode === "create" ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...current.form, requestId: current.requestId, expected: current.session,
          fingerprint: confirmation.movePreview?.fingerprint }) });
      const result = await response.json();
      if (!response.ok) {
        if (moving && response.status === 409) setConfirmation(null);
        throw new Error(result.error ?? "Não foi possível salvar.");
      }
      setConfirmation(null); setNotice(moving ? "Sessão remanejada. Consulte os alertas e o histórico da sessão." :
        current.mode === "create" ? "Sessão criada com sucesso." : "Sessão atualizada com sucesso.");
      await refresh(); await refreshAlerts();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Falha de conexão."); }
    finally { setBusy(false); }
  };
  const showHistory = async (session: ScheduleAdminSession) => {
    setError("");
    try {
      const response = await fetch(`/api/admin/schedule/sessions/${session.id}/history`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Histórico indisponível.");
      setHistory({ session, events: result.events });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Falha de conexão."); }
  };

  const markAlertRead = async (id: string) => {
    const response = await fetch(`/api/admin/schedule/alerts/${id}/read`, { method: "POST" });
    if (!response.ok) { setError("Não foi possível marcar o alerta como lido."); return; }
    await refreshAlerts();
  };
  const retryNotifications = async () => {
    setBusy(true); setError(""); setNotice(""); setProcessingFeedback(null);
    try {
      const response = await fetch("/api/admin/schedule/notifications/process", { method: "POST" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Processamento indisponível.");
      setProcessingFeedback(notificationProcessingFeedback(result)); await refreshAlerts();
    } catch (cause) { setProcessingFeedback({ message: cause instanceof Error ? cause.message : "Falha de conexão.", tone: "warning" }); }
    finally { setBusy(false); }
  };

  return <>
    <AdminWeeklyPreset onGenerated={refresh} />
    <div className="mb-6 flex flex-wrap items-end gap-3 rounded-lg bg-white p-4 text-slate-950 shadow-[6px_6px_0_rgba(0,0,0,0.25)]">
      <label className="min-w-36 flex-1 text-sm font-semibold">De<input className={input} type="date" value={from} onChange={event => setFrom(event.target.value)} /></label>
      <label className="min-w-36 flex-1 text-sm font-semibold">Até<input className={input} type="date" value={to} onChange={event => setTo(event.target.value)} /></label>
      <label className="min-w-36 flex-1 text-sm font-semibold">Status<select className={input} value={status} onChange={event => setStatus(event.target.value)}><option value="all">Todos</option><option value="aberta">Aberta</option><option value="fechada">Fechada</option></select></label>
      <button type="button" onClick={() => void refresh()} className={`${button} flex items-center gap-2 border border-[#8b2be8] text-[#5b2396]`}><RefreshCw size={17} /> Atualizar</button>
      <button type="button" onClick={() => { setShowAlerts(!showAlerts); void refreshAlerts(); }} className={`${button} flex items-center gap-2 border border-[#8b2be8] text-[#5b2396]`}><Bell size={17} /> Alertas {alerts.filter(alert => !alert.read_at).length > 0 && `(${alerts.filter(alert => !alert.read_at).length})`}</button>
      <button type="button" onClick={openCreate} className={`${button} flex items-center gap-2 bg-[#8b2be8] text-white`}><CalendarPlus size={18} /> Nova Sessão</button>
    </div>
    {showAlerts && <section className="mb-6 rounded-lg bg-white p-4 text-slate-950" aria-label="Alertas internos">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-bold">Alertas de remanejamento</h2>{localNotificationProcessingEnabled && <button type="button" disabled={busy} onClick={() => void retryNotifications()} className={`${button} border border-[#8b2be8] text-[#5b2396]`}>Processar notificações locais</button>}</div>
      {localNotificationProcessingEnabled && processingFeedback && <p role={processingFeedback.tone === "warning" ? "alert" : "status"} className={`mt-3 rounded-lg border px-3 py-2 text-sm font-medium ${processingFeedback.tone === "warning" ? "border-amber-300 bg-amber-50 text-amber-950" : processingFeedback.tone === "success" ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-slate-200 bg-slate-50 text-slate-800"}`}>{processingFeedback.message}</p>}
      {alerts.length === 0 && <p className="mt-3 text-sm">Nenhum alerta registrado.</p>}
      <ul className="mt-3 divide-y divide-slate-200">{alerts.map(alert => <li key={alert.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
        <div><p className="font-semibold">{alert.old_date && dateLabel(alert.old_date)} {alert.old_time && timeLabel(alert.old_time)} → {alert.new_date && dateLabel(alert.new_date)} {alert.new_time && timeLabel(alert.new_time)}</p>
          <p className="break-all text-slate-600">Sessões: {alert.source_session_id ?? "-"} → {alert.destination_session_id ?? "-"}</p>
          <p>{countLabel(alert.affected_candidates, "candidato", "candidatos")} · {countLabel(alert.affected_bookings, "agendamento", "agendamentos")} · Notificações: {notificationStateLabel(alert.notification_state, localNotificationProcessingEnabled)}</p>
          <p className="text-slate-600">{new Date(alert.created_at).toLocaleString("pt-BR")} · Operador: {alert.operator_user_id}</p>
          <span className={`mt-1 inline-flex rounded-full border px-2.5 py-0.5 text-xs font-bold ${alert.read_at ? "border-emerald-300 bg-emerald-100 text-emerald-900" : "border-red-300 bg-red-100 text-red-900"}`}>{alert.read_at ? "Lido" : "Não lido"}</span></div>
        {!alert.read_at && <button type="button" onClick={() => void markAlertRead(alert.id)} className="font-bold text-[#5b2396] hover:underline">Marcar como lido</button>}
      </li>)}</ul>
    </section>}
    {notice && <p role="status" className="mb-4 rounded-lg bg-emerald-100 p-3 text-emerald-900">{notice}</p>}
    {error && <p role="alert" className="mb-4 rounded-lg bg-red-100 p-3 text-red-900">{error}</p>}
    <div className="overflow-x-auto rounded-lg border-2 border-black bg-white text-slate-950 shadow-[7px_7px_0_rgba(0,0,0,0.26)]">
      <table className="w-full min-w-[930px] text-left text-sm">
        <thead className="bg-[#efe5fc] text-[#5b2396]"><tr>{["Data", "Dia da semana", "Horário", "Capacidade", "Ocupadas", "Disponíveis", "Status", "Ações"].map(label => <th key={label} className="px-3 py-4">{label}</th>)}</tr></thead>
        <tbody>{sessions.map(session => <tr key={session.id} className="border-t border-slate-200">
          <td className="px-3 py-4 font-semibold">{dateLabel(session.session_date)}</td>
          <td className="px-3 py-4 capitalize">{weekday(session.session_date)}</td>
          <td className="px-3 py-4">{timeLabel(session.start_time)}</td>
          <td className="px-3 py-4">{session.capacity}</td>
          <td className="px-3 py-4">{session.occupied_spots}</td>
          <td className="px-3 py-4">{session.available_spots}</td>
          <td className="px-3 py-4"><span className={`rounded-full px-3 py-1 font-semibold ${session.status === "fechada" ? "bg-slate-200 text-slate-800" : "bg-emerald-100 text-emerald-800"}`}>{session.status === "fechada" ? "Fechada" : "Aberta"}</span></td>
          <td className="flex flex-wrap gap-2 px-3 py-4">
            <button type="button" onClick={() => openEdit(session)} className="inline-flex items-center gap-1 font-bold text-[#5b2396] hover:underline"><Pencil size={15} /> Editar</button>
            <button type="button" onClick={() => openEdit(session, session.status === "fechada" ? "aberta" : "fechada")} className="font-bold text-[#5b2396] hover:underline">{session.status === "fechada" ? "Abrir" : "Fechar"}</button>
            <button type="button" onClick={() => void showHistory(session)} className="inline-flex items-center gap-1 font-bold text-[#5b2396] hover:underline"><History size={15} /> Histórico</button>
          </td>
        </tr>)}</tbody>
      </table>
      {loading && <p className="p-8 text-center">Carregando sessões...</p>}
      {!loading && sessions.length === 0 && <p className="p-8 text-center">Nenhuma sessão encontrada para os filtros selecionados.</p>}
    </div>
    {editor && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" role="presentation">
      <section role="dialog" aria-modal="true" aria-labelledby="schedule-editor-title" className="w-full max-w-xl rounded-lg bg-white p-6 text-slate-950 shadow-xl">
        <div className="mb-5 flex items-start justify-between"><h2 id="schedule-editor-title" className="text-2xl font-bold">{editor.mode === "create" ? "Nova Sessão" : "Editar sessão"}</h2><button aria-label="Fechar" onClick={() => setEditor(null)}><X /></button></div>
        {error && <p role="alert" className="mb-4 rounded-lg bg-red-100 p-3 text-sm text-red-900">{error}</p>}
        {editor.session && <p className="mb-4 text-sm text-slate-600">Ocupação: {editor.session.occupied_spots} de {editor.session.capacity}. Vínculos: {countLabel(editor.session.linked_candidates, "candidato", "candidatos")}, {countLabel(editor.session.linked_bookings, "agendamento", "agendamentos")}.</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="text-sm font-semibold">Data<input type="date" required min={today()} className={input} value={editor.form.date} onChange={e => setEditor({ ...editor, form: { ...editor.form, date: e.target.value } })} /></label>
          <label className="text-sm font-semibold">Horário<input type="time" required className={input} value={editor.form.time} onChange={e => setEditor({ ...editor, form: { ...editor.form, time: e.target.value } })} /></label>
          <label className="text-sm font-semibold">Capacidade<input type="number" required min={1} max={10000} className={input} value={editor.form.capacity} onChange={e => setEditor({ ...editor, form: { ...editor.form, capacity: Number(e.target.value) } })} /></label>
          <label className="text-sm font-semibold">Status<select className={input} value={editor.form.status} onChange={e => setEditor({ ...editor, form: { ...editor.form, status: e.target.value as Form["status"] } })}><option value="aberta">Aberta</option><option value="fechada">Fechada</option></select></label>
        </div>
        <label className="mt-4 block text-sm font-semibold">Motivo<textarea className={input} maxLength={1000} rows={2} value={editor.form.reason} onChange={e => setEditor({ ...editor, form: { ...editor.form, reason: e.target.value } })} /></label>
        <div className="mt-6 flex justify-end gap-3"><button className={`${button} bg-slate-200`} onClick={() => setEditor(null)}>Cancelar</button><button disabled={busy} className={`${button} bg-[#8b2be8] text-white`} onClick={() => void prepare(editor)}>{busy ? "Preparando prévia..." : "Continuar"}</button></div>
      </section>
    </div>}
    {confirmation && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" role="presentation">
      <section role="dialog" aria-modal="true" aria-labelledby="schedule-confirm-title" className="w-full max-w-xl rounded-lg bg-white p-6 text-slate-950 shadow-xl">
        <h2 id="schedule-confirm-title" className="text-2xl font-bold">{confirmation.title}</h2>
        {error && <p role="alert" className="mt-4 rounded-lg bg-red-100 p-3 text-red-900">{error}</p>}
        {confirmation.editor.session && <p className="mt-4">Antes: {dateLabel(confirmation.editor.session.session_date)} às {timeLabel(confirmation.editor.session.start_time)}, {confirmation.editor.session.capacity} vagas, {confirmation.editor.session.status}.</p>}
        <p className="mt-2">Depois: {dateLabel(confirmation.editor.form.date)} às {confirmation.editor.form.time}, {confirmation.editor.form.capacity} vagas, {confirmation.editor.form.status}.</p>
        <p className="mt-4 text-sm text-slate-700">{confirmation.impact}</p>
        {confirmation.movePreview && <div className="mt-4 space-y-2 border-t border-slate-200 pt-4 text-sm">
          <p><strong>{countLabel(confirmation.movePreview.eligible_candidates, "candidato elegível", "candidatos elegíveis")}</strong> em <strong>{countLabel(confirmation.movePreview.affected_bookings, "agendamento", "agendamentos")}</strong>; <strong>{countLabel(confirmation.movePreview.preserved_candidates, "registro histórico preservado", "registros históricos preservados")}</strong>.</p>
          <p>Avulsos que serão remanejados: {confirmation.movePreview.affected_manual_bookings}. Avulsos históricos permanecem na origem. Ocupação prévia no destino: {confirmation.movePreview.destination_occupied}. Vagas restantes: {confirmation.movePreview.destination_available}.</p>
          <p>Contatos a notificar: {confirmation.movePreview.email_count}.</p>
          {confirmation.movePreview.warnings.map((warning, index) => <p key={index} className="text-amber-800">{warning}</p>)}
          {confirmation.movePreview.conflicts.map((conflict, index) => <p key={index} role="alert" className="text-red-800">{conflict}</p>)}
        </div>}
        <div className="mt-6 flex justify-end gap-3"><button disabled={busy} className={`${button} bg-slate-200`} onClick={() => { setEditor(confirmation.editor); setConfirmation(null); }}>Cancelar</button><button disabled={busy || (confirmation.movePreview && !confirmation.movePreview.can_confirm)} className={`${button} bg-[#8b2be8] text-white`} onClick={() => void save()}>{busy ? "Salvando..." : confirmation.movePreview ? "Confirmar remanejamento" : confirmation.editor.mode === "create" ? "Confirmar criação" : confirmation.editor.session?.status !== "fechada" && confirmation.editor.form.status === "fechada" ? "Confirmar fechamento" : "Confirmar alteração"}</button></div>
      </section>
    </div>}
    {history && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" role="presentation">
      <section role="dialog" aria-modal="true" aria-labelledby="schedule-history-title" className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white p-6 text-slate-950 shadow-xl">
        <div className="flex justify-between"><h2 id="schedule-history-title" className="text-2xl font-bold">Histórico da sessão</h2><button aria-label="Fechar" onClick={() => setHistory(null)}><X /></button></div>
        <p className="mt-2 text-sm">{dateLabel(history.session.session_date)} às {timeLabel(history.session.start_time)}</p>
        {history.events.length === 0 && <p className="mt-6">Nenhuma alteração registrada.</p>}
        <ol className="mt-4 space-y-3">{history.events.map(event => <li key={event.id} className="rounded border border-slate-200 p-3 text-sm">
          <p className="font-bold">{event.operation.toUpperCase()} · {new Date(event.created_at).toLocaleString("pt-BR")}</p>
          <p>De {event.old_date ? `${dateLabel(event.old_date)} às ${timeLabel(event.old_time ?? "")}` : "nova sessão"} para {event.new_date ? `${dateLabel(event.new_date)} às ${timeLabel(event.new_time ?? "")}` : "-"}</p>
          <p>Capacidade: {event.old_capacity ?? "-"} → {event.new_capacity ?? "-"}; status: {event.old_status ?? "-"} → {event.new_status ?? "-"}</p>
          <p>{countLabel(event.affected_candidates, "candidato", "candidatos")}; {countLabel(event.affected_bookings, "agendamento", "agendamentos")}. Motivo: {event.reason}</p>
          <p className="text-slate-500">Operador: {event.operator_user_id}</p>
        </li>)}</ol>
      </section>
    </div>}
  </>;
}
