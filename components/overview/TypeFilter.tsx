"use client";

import { useMemo } from "react";
import type { Project } from "@/lib/overview";

export const NO_TYPE_LABEL = "Sem tipo";

// Tipos de card (Tarefa, Bug, História...) presentes nos projetos, em ordem alfabética.
export function issueTypesOf(projects: Project[]): string[] {
  return Array.from(new Set(projects.map((project) => project.issueType ?? NO_TYPE_LABEL))).sort((a, b) =>
    a.localeCompare(b),
  );
}

export function matchesIssueType(project: Project, type: string): boolean {
  return type === "todos" || (project.issueType ?? NO_TYPE_LABEL) === type;
}

// Filtro "Tipo de card", compartilhado entre as telas. As opções vêm dos dados sincronizados do Jira.
export default function TypeFilter({
  projects,
  value,
  onChange,
  id = "filter-type",
}: {
  projects: Project[];
  value: string;
  onChange: (value: string) => void;
  id?: string;
}) {
  const types = useMemo(() => issueTypesOf(projects), [projects]);
  return (
    <div>
      <label className="label" htmlFor={id}>Tipo de card</label>
      <select id={id} className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="todos">Todos</option>
        {types.map((type) => (
          <option key={type} value={type}>
            {type}
          </option>
        ))}
      </select>
    </div>
  );
}
