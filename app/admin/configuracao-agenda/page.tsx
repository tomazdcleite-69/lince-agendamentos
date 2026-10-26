import Link from "next/link";
import { notFound } from "next/navigation";
import AdminSidebar from "@/components/AdminSidebar";
import AdminSchedulePage from "@/components/AdminSchedulePage";
import LogoutButton from "@/components/LogoutButton";
import { getScheduleAdminUser, requireAdminUser } from "@/lib/auth";
import { homologMailCaptureEnabled } from "@/lib/scheduleHomologNotifications";

export const dynamic = "force-dynamic";

export default async function ScheduleConfigurationPage() {
  if (process.env.LINCE_SCHEDULE_CONFIGURATION_ENABLED !== "true") notFound();
  await requireAdminUser("/admin/configuracao-agenda");
  if (!(await getScheduleAdminUser())) notFound();
  return (
    <main className="min-h-screen bg-[#5b2396] text-white lg:grid lg:grid-cols-[255px_minmax(0,1fr)]">
      <AdminSidebar activeSection="agenda" />
      <section className="min-w-0 px-4 py-8 sm:px-6 lg:px-8 xl:px-10">
        <header className="mb-8 flex flex-wrap items-start justify-between gap-6">
          <div>
            <h1 className="text-3xl font-black sm:text-4xl">Configuração de Agenda</h1>
            <p className="mt-2 text-white/85">Sessões da Sala de Testes</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link href="/admin" className="rounded-2xl bg-white px-5 py-3 text-sm font-black uppercase text-black! shadow-[6px_6px_0_rgba(0,0,0,0.32)]">Voltar ao painel</Link>
            <LogoutButton />
          </div>
        </header>
        <AdminSchedulePage localNotificationProcessingEnabled={homologMailCaptureEnabled()} />
      </section>
    </main>
  );
}
