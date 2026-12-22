import Kpi from "@/components/overview/Kpi";
import { NO_OWNER_LABEL, daysBetween, type FrontInput, type Project } from "@/lib/overview";

const DEV_STATUS = "Com Desenvolvimento";

interface Props {
  projects: Project[];
  frontById: Map<string, FrontInput>;
  today: string;
}

function formatDate(value: string) {
  const [year, month, day] = value.slice(0, 10).split("-");
  return `${day}/${month}/${year}`;
}

export default function DevelopmentTime({ projects, frontById, today }: Props) {
  // Dias corridos desde a entrega ao Desenvolvimento; sem data fica no fim da lista.
  const rows = projects
    .filter((project) => project.jiraStatus === DEV_STATUS)
    .map((project) => ({
      project,
      days: project.devDeliveredAt ? daysBetween(project.devDeliveredAt.slice(0, 10), today) : null,
    }))
    .sort((a, b) => (b.days ?? -Infinity) - (a.days ?? -Infinity));

  // Datas futuras são erro de preenchimento e não entram na média.
  const valid = rows.map((row) => row.days).filter((days): days is number => days !== null && days >= 0);
  const average = valid.length ? Math.round(valid.reduce((sum, days) => sum + days, 0) / valid.length) : null;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <Kpi label="Com Desenvolvimento" value={rows.length} hint="itens neste status" tone="text-blue-600" />
        <Kpi label="Tempo médio" value={average === null ? "—" : `${average} d`} hint="desde a entrega ao Desenvolvimento" tone="text-slate-900" />
        <Kpi label="Mais antigo" value={valid.length ? `${Math.max(...valid)} d` : "—"} hint="há mais tempo na fila" tone="text-amber-600" />
      </div>

      <div className="card overflow-x-auto p-0">
        <table className="w-full min-w-[640px] text-sm">
          <thead>
            <tr className="border-b border-slate-100 text-left text-xs uppercase tracking-wide text-slate-500">
              <th className="px-4 py-3 font-medium">Projeto</th>
              <th className="px-3 py-3 font-medium">Frente</th>
              <th className="px-3 py-3 font-medium">Responsável</th>
              <th className="px-3 py-3 font-medium">Entregue em</th>
              <th className="px-4 py-3 text-right font-medium">Tempo</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-4 text-slate-500">Nenhum projeto com o Desenvolvimento nesta seleção.</td>
              </tr>
            )}
            {rows.map(({ project, days }) => (
              <tr key={project.id} className="border-b border-slate-50">
                <td className="px-4 py-3">
                  <span className="font-medium text-slate-900">{project.name}</span>
                  <span className="ml-2 text-xs text-slate-400">{project.key}</span>
                </td>
                <td className="px-3 py-3">{frontById.get(project.frontId)?.name ?? "—"}</td>
                <td className="px-3 py-3">{project.owner ?? NO_OWNER_LABEL}</td>
                <td className="px-3 py-3">{project.devDeliveredAt ? formatDate(project.devDeliveredAt) : "—"}</td>
                <td className="px-4 py-3 text-right font-medium">
                  {days === null ? "sem data" : days < 0 ? <span className="text-red-600">data futura</span> : `${days} d`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
