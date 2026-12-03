"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { ScheduleWeeklyPresetPreview, ScheduleWeeklyPresetRule } from "@/types";

type PresetResponse = {
  state: { enabled: boolean; horizon_weeks: number; revision: number };
  rules: ScheduleWeeklyPresetRule[];
  exceptions: { date: string; reason: string }[];
  preview: ScheduleWeeklyPresetPreview;
};

const weekdays = ["Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado", "Domingo"];
const input = "rounded border border-slate-300 bg-white px-2 py-2 text-sm text-slate-950";
const button = "rounded px-3 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50";
const formatDate = (date: string) => date.split("-").reverse().join("/");

export default function AdminWeeklyPreset({ onGenerated }: { onGenerated: () => Promise<void> }) {
  const [data, setData] = useState<PresetResponse | null>(null);
  const [rules, setRules] = useState<ScheduleWeeklyPresetRule[]>([]);
  const [horizonWeeks, setHorizonWeeks] = useState(8);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    const response = await fetch("/api/admin/schedule/weekly-preset", { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Não foi possível consultar o preset.");
    const fresh = result as PresetResponse;
    setData(fresh); setRules(fresh.rules); setHorizonWeeks(fresh.state.horizon_weeks); setDirty(false);
  }, []);
  useEffect(() => {
    let active = true;
    void fetch("/api/admin/schedule/weekly-preset", { cache: "no-store" })
      .then(async response => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error ?? "Não foi possível consultar o preset.");
        if (active) {
          const fresh = result as PresetResponse;
          setData(fresh); setRules(fresh.rules); setHorizonWeeks(fresh.state.horizon_weeks);
        }
      }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : "Falha de conexão."); });
    return () => { active = false; };
  }, []);

  const updateRule = (index: number, change: Partial<ScheduleWeeklyPresetRule>) => {
    setRules(previous => previous.map((rule, position) => position === index ? { ...rule, ...change } : rule));
    setDirty(true); setNotice("");
  };
  const save = async () => {
    if (!data) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch("/api/admin/schedule/weekly-preset", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: data.state.revision, horizonWeeks, rules }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Não foi possível salvar o preset.");
      await load();
      setNotice("Preset salvo. A reposição está pausada até você confirmar a prévia.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Falha de conexão."); }
    finally { setBusy(false); }
  };
  const generate = async () => {
    if (!data || dirty) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch("/api/admin/schedule/weekly-preset/generate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: data.preview.revision, expectedToday: data.preview.today }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Não foi possível gerar as sessões.");
      setConfirm(false);
      await load(); await onGenerated();
      setNotice(`${result.created} sessões criadas; ${result.existing} horários já existentes foram preservados. A reposição diária depende da ativação posterior do Cron.`);
    } catch (cause) {
      setConfirm(false);
      setError(cause instanceof Error ? cause.message : "Falha de conexão. Atualize a prévia.");
      try { await load(); } catch { /* Keep the original error visible. */ }
    } finally { setBusy(false); }
  };

  return <section aria-label="Preset semanal" className="mb-6 rounded-lg bg-white p-4 text-slate-950 shadow-[6px_6px_0_rgba(0,0,0,0.25)] sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-xl font-bold">Preset semanal</h2>
        <p className="mt-1 text-sm text-slate-600">{data?.state.enabled ? "Geração inicial confirmada; verificar ativação do Cron" : "Geração inicial pendente; Cron pausado"}</p>
      </div>
      <label className="text-sm font-semibold">Antecedência de geração
        <select className={`ml-2 ${input}`} value={horizonWeeks} onChange={event => { setHorizonWeeks(Number(event.target.value)); setDirty(true); }}>
          {Array.from({ length: 12 }, (_, index) => index + 1).map(weeks => <option key={weeks} value={weeks}>{weeks} {weeks === 1 ? "semana" : "semanas"}</option>)}
        </select>
      </label>
    </div>
    {error && <p role="alert" className="mt-3 rounded bg-red-100 p-3 text-sm text-red-900">{error}</p>}
    {notice && <p role="status" className="mt-3 rounded bg-emerald-100 p-3 text-sm text-emerald-900">{notice}</p>}
    <div className="mt-4 overflow-x-auto">
      <table className="w-full min-w-[580px] text-left text-sm">
        <thead><tr className="border-b border-slate-200 text-slate-600"><th className="py-2">Dia</th><th>Horário</th><th>Capacidade</th><th>Status</th><th><span className="sr-only">Remover</span></th></tr></thead>
        <tbody>{rules.map((rule, index) => <tr key={index} className="border-b border-slate-100">
          <td className="py-2"><select aria-label={`Dia da regra ${index + 1}`} className={input} value={rule.weekday} onChange={event => updateRule(index, { weekday: Number(event.target.value) })}>{weekdays.map((day, weekday) => <option key={day} value={weekday + 1}>{day}</option>)}</select></td>
          <td><input aria-label={`Horário da regra ${index + 1}`} type="time" className={input} value={rule.time} onChange={event => updateRule(index, { time: event.target.value })} /></td>
          <td><input aria-label={`Capacidade da regra ${index + 1}`} type="number" min={1} max={10000} className={`w-24 ${input}`} value={rule.capacity} onChange={event => updateRule(index, { capacity: Number(event.target.value) })} /></td>
          <td><select aria-label={`Status da regra ${index + 1}`} className={input} value={rule.status} onChange={event => updateRule(index, { status: event.target.value as ScheduleWeeklyPresetRule["status"] })}><option value="aberta">Aberta</option><option value="fechada">Fechada</option></select></td>
          <td><button type="button" aria-label={`Remover regra ${index + 1}`} title="Remover regra" className="rounded p-2 text-red-700 hover:bg-red-50" onClick={() => { setRules(previous => previous.filter((_, position) => position !== index)); setDirty(true); }}><Trash2 size={17} /></button></td>
        </tr>)}</tbody>
      </table>
    </div>
    <div className="mt-4 flex flex-wrap gap-2">
      <button type="button" disabled={!data || rules.length >= 28} className={`${button} inline-flex items-center gap-1 border border-[#8b2be8] text-[#5b2396]`} onClick={() => { setRules(previous => [...previous, { weekday: 1, time: "08:30", capacity: 15, status: "aberta" }]); setDirty(true); }}><Plus size={16} /> Adicionar horário</button>
      <button type="button" disabled={!data || !dirty || busy || rules.length === 0} className={`${button} bg-[#5b2396] text-white`} onClick={() => void save()}>{busy ? "Aguarde..." : "Salvar preset"}</button>
      <button type="button" disabled={dirty || busy || !data || rules.length === 0} className={`${button} bg-emerald-700 text-white`} onClick={() => { setError(""); setConfirm(true); }}>Revisar datas e gerar</button>
    </div>
    {data && !dirty && <p className="mt-4 text-sm text-slate-600">Até {formatDate(data.preview.through)}: {data.preview.toCreate.length} horários novos; {data.preview.existing.length} já existentes e preservados.</p>}
    {data && data.exceptions.length > 0 && <p className="mt-2 text-sm text-slate-600">Datas excluídas da geração automática: {data.exceptions.map(item => formatDate(item.date)).join(", ")}.</p>}
    {dirty && <p className="mt-4 text-sm text-amber-800">Salve as regras para atualizar a prévia. Salvar pausa a reposição até nova confirmação.</p>}
    {confirm && data && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="preset-confirm-title" className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white p-5 text-slate-950 shadow-xl">
        <h3 id="preset-confirm-title" className="text-xl font-bold">Gerar sessões e ativar reposição?</h3>
        <p className="mt-2 text-sm">{data.preview.toCreate.length} horários serão criados até {formatDate(data.preview.through)}. {data.preview.existing.length} já existentes serão preservados, inclusive os fechados e editados manualmente.</p>
        {data.exceptions.length > 0 && <p className="mt-2 text-sm font-semibold text-red-800">Não serão geradas sessões em {data.exceptions.map(item => formatDate(item.date)).join(" ou ")}.</p>}
        <ul className="mt-4 grid gap-1 text-sm sm:grid-cols-2">{data.preview.toCreate.map(slot => <li key={`${slot.date}-${slot.time}`}>{formatDate(slot.date)} às {slot.time} · {slot.capacity} vagas · {slot.status}</li>)}</ul>
        {data.preview.existing.length > 0 && <details className="mt-4 text-sm"><summary className="cursor-pointer font-semibold">Horários já existentes ({data.preview.existing.length})</summary><ul className="mt-2 grid gap-1 sm:grid-cols-2">{data.preview.existing.map(slot => <li key={`${slot.date}-${slot.time}`}>{formatDate(slot.date)} às {slot.time} · {slot.status}</li>)}</ul></details>}
        <p className="mt-4 text-sm text-slate-600">A capacidade e os vínculos serão revalidados sob lock. Um conflito cancela toda esta geração, sem criar sessões parciais.</p>
        <div className="mt-5 flex justify-end gap-2"><button type="button" disabled={busy} className={`${button} bg-slate-200`} onClick={() => setConfirm(false)}>Cancelar</button><button type="button" disabled={busy} className={`${button} bg-emerald-700 text-white`} onClick={() => void generate()}>{busy ? "Gerando..." : "Confirmar geração"}</button></div>
      </div>
    </div>}
  </section>;
}
