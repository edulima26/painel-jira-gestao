import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-secret",
};

const PAGE_SIZE = 100;

interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary: string;
    issuetype?: { name?: string; hierarchyLevel?: number; subtask?: boolean };
    status?: { name?: string; statusCategory?: { key?: string } };
    assignee?: { emailAddress?: string; displayName?: string } | null;
    parent?: { id?: string; key?: string; fields?: { issuetype?: { name?: string } } } | null;
    duedate?: string | null;
    updated?: string | null;
    project?: { name?: string };
    priority?: { id?: string; name?: string } | null;
    created?: string | null;
    resolutiondate?: string | null;
    // campos personalizados (customfield_XXXXX) chegam por id
    [key: string]: unknown;
  };
}

interface JiraFieldDef {
  id: string;
  name: string;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function jiraSearch(
  siteUrl: string,
  authHeader: string,
  jql: string,
  fields: string[],
): Promise<JiraIssue[]> {
  const issues: JiraIssue[] = [];
  let nextPageToken: string | undefined;
  // deno-lint-ignore no-constant-condition
  while (true) {
    const body: Record<string, unknown> = { jql, fields, maxResults: PAGE_SIZE };
    if (nextPageToken) body.nextPageToken = nextPageToken;

    // Endpoint atual da Atlassian (o antigo /rest/api/3/search foi descontinuado em 2025
    // e responde 410 Gone). Este usa paginação por cursor (nextPageToken), não por startAt/total.
    const res = await fetch(`${siteUrl}/rest/api/3/search/jql`, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Jira search falhou (status ${res.status}) para JQL "${jql}": ${text.slice(0, 300)}`);
    }

    const data = await res.json();
    issues.push(...(data.issues ?? []));

    if (data.isLast || !data.nextPageToken || (data.issues ?? []).length === 0) break;
    nextPageToken = data.nextPageToken;
  }
  return issues;
}

function quoteJqlValue(value: string) {
  return `"${value.replace(/"/g, '\\"')}"`;
}

// Valores terminados em "()" (ex.: subTaskIssueTypes()) são funções JQL e não levam aspas.
function issueTypeClause(types: string[]) {
  const isFunction = (type: string) => type.endsWith("()");
  if (types.length === 1 && isFunction(types[0])) return `issuetype in ${types[0]}`;
  return `issuetype in (${types.map((type) => (isFunction(type) ? type : quoteJqlValue(type))).join(",")})`;
}

function normalizeName(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

// Resolve ids de campos personalizados pelo nome (ex.: "Trimestre" -> customfield_10050).
async function findFieldsByName(
  siteUrl: string,
  authHeader: string,
  targets: string[],
): Promise<Record<string, JiraFieldDef[]>> {
  const res = await fetch(`${siteUrl}/rest/api/3/field`, {
    headers: { Authorization: authHeader, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Jira /field falhou (status ${res.status}).`);
  const all: JiraFieldDef[] = await res.json();

  const result: Record<string, JiraFieldDef[]> = {};
  for (const target of targets) {
    const exact = all.filter((f) => normalizeName(f.name) === target);
    const partial = all.filter((f) => normalizeName(f.name).includes(target));
    result[target] = (exact.length > 0 ? exact : partial).map((f) => ({ id: f.id, name: f.name }));
  }
  return result;
}

// Converte o valor de um campo do Jira (texto, lista de opções, select, etc.) em texto simples.
function fieldText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(fieldText).filter((part): part is string => part !== null);
    return parts.length > 0 ? parts.join(", ") : null;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const main = fieldText(obj.value ?? obj.name ?? obj.displayName ?? obj.title ?? null);
    const child = fieldText(obj.child ?? null);
    if (main && child) return `${main} / ${child}`;
    return main;
  }
  return null;
}

// Converte a descrição do Jira (ADF, um JSON em árvore) em texto simples.
function adfToText(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (typeof node !== "object") return "";

  const item = node as { type?: string; text?: string; content?: unknown[]; attrs?: Record<string, unknown> };
  if (item.type === "text") return item.text ?? "";
  if (item.type === "hardBreak") return "\n";
  if (item.type === "mention") return String(item.attrs?.text ?? "");
  if (item.type === "emoji") return String(item.attrs?.text ?? item.attrs?.shortName ?? "");
  if (item.type === "inlineCard") return String(item.attrs?.url ?? "");

  const inner = (Array.isArray(item.content) ? item.content : []).map(adfToText);
  switch (item.type) {
    case "paragraph":
    case "heading":
    case "codeBlock":
      return `${inner.join("")}\n`;
    case "listItem":
      return `- ${inner.join("").trim()}\n`;
    case "tableRow":
      return `${inner.map((cell) => cell.trim()).join(" | ")}\n`;
    default:
      return inner.join("");
  }
}

function descriptionText(issue: JiraIssue): string | null {
  const text = adfToText(issue.fields.description).replace(/\n{3,}/g, "\n\n").trim();
  return text === "" ? null : text;
}

function pickFieldText(issue: JiraIssue, ids: string[]) {
  for (const id of ids) {
    const text = fieldText(issue.fields[id]);
    if (text) return text;
  }
  return null;
}

// Data de conclusão: a resolução do Jira; se o fluxo não preenche, usa a última atualização de quem está concluído.
function resolvedAt(issue: JiraIssue): string | null {
  if (issue.fields.resolutiondate) return issue.fields.resolutiondate;
  return issue.fields.status?.statusCategory?.key === "done" ? issue.fields.updated ?? null : null;
}

function countByIssueType(issues: JiraIssue[]) {
  const counts: Record<string, number> = {};
  for (const issue of issues) {
    const label = issue.fields.issuetype?.name ?? "desconhecido";
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}

function countByParentType(issues: JiraIssue[]) {
  const counts: Record<string, number> = {};
  for (const issue of issues) {
    const parent = issue.fields.parent;
    const label = parent ? (parent.fields?.issuetype?.name ?? "tipo desconhecido") : "sem pai";
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const serviceClient = createClient(supabaseUrl, serviceRoleKey);

  let triggeredBy: "admin" | "scheduled" = "admin";

  try {
    const syncSecret = req.headers.get("x-sync-secret");
    if (syncSecret) {
      const { data: validSecret } = await serviceClient.rpc("jira_verify_cron_secret", { p_secret: syncSecret });
      if (!validSecret) return jsonResponse({ error: "Segredo de sincronização inválido." }, 401);
      triggeredBy = "scheduled";
    } else {
      const authHeader = req.headers.get("Authorization") ?? "";
      const userClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: authHeader } },
      });
      const { data: userData, error: userError } = await userClient.auth.getUser();
      if (userError || !userData.user) return jsonResponse({ error: "Não autenticado." }, 401);

      const { data: isAdmin } = await userClient.rpc("is_admin");
      if (!isAdmin) return jsonResponse({ error: "Apenas administradores podem disparar a sincronização." }, 403);
    }
  } catch (error) {
    console.error("jira-sync auth error", error);
    return jsonResponse({ error: "Falha ao validar autenticação." }, 401);
  }

  let connectionId: string | undefined;
  let logId: string | undefined;

  try {
    const { data: connections, error: connError } = await serviceClient.rpc("jira_get_decrypted_connection");
    if (connError) throw connError;
    const connection = connections?.[0];
    if (!connection) return jsonResponse({ error: "Nenhuma conexão com o Jira configurada ainda." }, 400);
    connectionId = connection.id;

    if (triggeredBy === "scheduled" && connection.last_sync_at) {
      const minutesSinceLastSync = (Date.now() - new Date(connection.last_sync_at).getTime()) / 60000;
      if (minutesSinceLastSync < connection.sync_interval_minutes) {
        return jsonResponse({ skipped: true, reason: "Intervalo de sincronização ainda não atingido." });
      }
    }

    const { data: logRow, error: logError } = await serviceClient
      .from("sync_logs")
      .insert({ jira_connection_id: connection.id, status: "running" })
      .select("id")
      .single();
    if (logError) throw logError;
    logId = logRow.id;

    const { data: mappingRows } = await serviceClient
      .from("issue_type_mapping")
      .select("jira_issue_type, platform_concept")
      .eq("jira_connection_id", connection.id);

    const mapping = mappingRows && mappingRows.length > 0
      ? mappingRows
      : [
        { jira_issue_type: "Epic", platform_concept: "frente" },
        { jira_issue_type: "Story", platform_concept: "projeto" },
        { jira_issue_type: "Task", platform_concept: "atividade" },
      ];

    const typesFor = (concept: string) => mapping.filter((m) => m.platform_concept === concept).map((m) => m.jira_issue_type);
    const epicTypes = typesFor("frente");
    const storyTypes = typesFor("projeto");
    const taskTypes = typesFor("atividade");

    const authHeader = `Basic ${btoa(`${connection.account_email}:${connection.api_token}`)}`;

    // Campos "Trimestre" e "Planejamento inicial": ids resolvidos pelo nome. Se a busca de campos
    // falhar, a sincronização principal segue sem eles e o erro fica registrado no resumo.
    let quarterFields: JiraFieldDef[] = [];
    let planningFields: JiraFieldDef[] = [];
    let cardTypeFields: JiraFieldDef[] = [];
    let devDateFields: JiraFieldDef[] = [];
    let customFieldsError: string | null = null;
    try {
      const found = await findFieldsByName(connection.site_url, authHeader, ["trimestre", "planejamento inicial", "tipo do card", "entregue para desenvolvimento"]);
      quarterFields = found["trimestre"];
      planningFields = found["planejamento inicial"];
      cardTypeFields = found["tipo do card"];
      devDateFields = found["entregue para desenvolvimento"];
    } catch (error) {
      customFieldsError = error instanceof Error ? error.message : "Falha ao buscar campos personalizados.";
    }
    const quarterIds = quarterFields.map((f) => f.id);
    const planningIds = planningFields.map((f) => f.id);
    const cardTypeIds = cardTypeFields.map((f) => f.id);
    const devDateIds = devDateFields.map((f) => f.id);

    // Prioridades na ordem do Jira (a primeira é a mais alta): rank 0 = maior prioridade.
    const priorityRankById = new Map<string, number>();
    try {
      const prioritiesRes = await fetch(`${connection.site_url}/rest/api/3/priority`, {
        headers: { Authorization: authHeader, Accept: "application/json" },
      });
      if (prioritiesRes.ok) {
        const priorities: { id: string }[] = await prioritiesRes.json();
        priorities.forEach((priority, index) => priorityRankById.set(priority.id, index));
      }
    } catch (error) {
      console.error("jira-sync priorities error", error);
    }

    const fields = [
      "summary",
      "issuetype",
      "status",
      "assignee",
      "parent",
      "duedate",
      "updated",
      "priority",
      "created",
      "resolutiondate",
      "description",
      "project",
      ...quarterIds,
      ...planningIds,
      ...cardTypeIds,
      ...devDateIds,
    ];

    const { data: scopeRow } = await serviceClient
      .from("jira_connections")
      .select("jira_project")
      .eq("id", connection.id)
      .single();
    // jira_project aceita vários espaços separados por vírgula (ex.: "Canais Digitais e Processos, Comercial").
    const spaces = (scopeRow?.jira_project ?? "").split(",").map((value: string) => value.trim()).filter(Boolean);

    // Resolve cada espaço pelo nome ou chave (ignorando acentos, caixa e espaços sobrando) e filtra pela chave.
    // A lista de projetos visíveis ao token vai para o resumo, para diagnosticar nomes que não casam.
    let visibleProjects: { key: string; name: string }[] = [];
    try {
      const projectsRes = await fetch(`${connection.site_url}/rest/api/3/project/search?maxResults=200`, {
        headers: { Authorization: authHeader, Accept: "application/json" },
      });
      if (projectsRes.ok) {
        const projectsData = await projectsRes.json();
        visibleProjects = (projectsData.values ?? []).map((p: { key: string; name: string }) => ({ key: p.key, name: p.name }));
      }
    } catch (error) {
      console.error("jira-sync project list error", error);
    }
    const unresolvedSpaces: string[] = [];
    const spaceRefs = spaces.map((space: string) => {
      const match = visibleProjects.find(
        (p) => normalizeName(p.name) === normalizeName(space) || p.key.toLowerCase() === space.toLowerCase(),
      );
      if (!match) unresolvedSpaces.push(space);
      return match ? match.key : space;
    });
    const projectScope = spaceRefs.length > 0 ? `project in (${spaceRefs.map(quoteJqlValue).join(",")}) AND ` : "";

    const [epicIssues, storyIssues, taskIssues] = await Promise.all([
      jiraSearch(connection.site_url, authHeader, `${projectScope}${issueTypeClause(epicTypes)}`, fields),
      jiraSearch(connection.site_url, authHeader, `${projectScope}${issueTypeClause(storyTypes)}`, fields),
      jiraSearch(connection.site_url, authHeader, `${projectScope}${issueTypeClause(taskTypes)}`, fields),
    ]);

    const { data: profiles } = await serviceClient.from("profiles").select("id, email");
    const profileByEmail = new Map((profiles ?? []).map((p) => [p.email.toLowerCase(), p.id]));

    // 1) Frentes de trabalho (Épicos)
    const workFrontRows = epicIssues.map((issue) => {
      const assigneeEmail = issue.fields.assignee?.emailAddress?.toLowerCase();
      return {
        jira_connection_id: connection.id,
        jira_space: issue.fields.project?.name?.trim() ?? null,
        jira_issue_id: issue.id,
        jira_key: issue.key,
        name: issue.fields.summary,
        assignee_profile_id: assigneeEmail ? profileByEmail.get(assigneeEmail) ?? null : null,
        jira_assignee_email: issue.fields.assignee?.emailAddress ?? null,
        jira_assignee_name: issue.fields.assignee?.displayName ?? null,
        status: issue.fields.status?.name ?? null,
        status_category: issue.fields.status?.statusCategory?.key ?? null,
        due_date: issue.fields.duedate ?? null,
        quarter_label: pickFieldText(issue, quarterIds),
        initial_planning: pickFieldText(issue, planningIds),
        jira_updated_at: issue.fields.updated ?? null,
      };
    });

    let workFrontIdByJiraId = new Map<string, string>();
    if (workFrontRows.length > 0) {
      const { data: upsertedFronts, error } = await serviceClient
        .from("work_fronts")
        .upsert(workFrontRows, { onConflict: "jira_issue_id" })
        .select("id, jira_issue_id");
      if (error) throw error;
      workFrontIdByJiraId = new Map((upsertedFronts ?? []).map((r) => [r.jira_issue_id, r.id]));
    }

    // 2) Projetos (segundo nível: histórias, tarefas etc.). Épicos (hierarchyLevel 1) nunca são projetos,
    // mesmo quando o mapeamento usa uma função como standardIssueTypes().
    let skippedStories = 0;
    const skippedStoryList: Record<string, string | null>[] = [];
    const projectCandidates = storyIssues.filter((issue) => issue.fields.issuetype?.hierarchyLevel !== 1);
    const projectRows = projectCandidates
      .map((issue) => {
        const parentId = issue.fields.parent?.id;
        const workFrontId = parentId ? workFrontIdByJiraId.get(parentId) : undefined;
        if (!workFrontId) {
          skippedStories += 1;
          skippedStoryList.push({
            key: issue.key,
            name: issue.fields.summary,
            space: issue.fields.project?.name?.trim() ?? null,
            type: issue.fields.issuetype?.name ?? null,
            parent: issue.fields.parent?.key ?? null,
            status: issue.fields.status?.name ?? null,
          });
          return null;
        }
        const assigneeEmail = issue.fields.assignee?.emailAddress?.toLowerCase();
        return {
          work_front_id: workFrontId,
          jira_issue_id: issue.id,
          jira_key: issue.key,
          name: issue.fields.summary,
          issue_type: issue.fields.issuetype?.name ?? null,
          card_type: pickFieldText(issue, cardTypeIds),
          dev_delivered_at: pickFieldText(issue, devDateIds),
          assignee_profile_id: assigneeEmail ? profileByEmail.get(assigneeEmail) ?? null : null,
          jira_assignee_email: issue.fields.assignee?.emailAddress ?? null,
          jira_assignee_name: issue.fields.assignee?.displayName ?? null,
          status: issue.fields.status?.name ?? null,
          status_category: issue.fields.status?.statusCategory?.key ?? null,
          due_date: issue.fields.duedate ?? null,
          priority_name: issue.fields.priority?.name ?? null,
          priority_rank: issue.fields.priority?.id ? priorityRankById.get(issue.fields.priority.id) ?? null : null,
          jira_created_at: issue.fields.created ?? null,
          jira_resolved_at: resolvedAt(issue),
          description: descriptionText(issue),
          quarter_label: pickFieldText(issue, quarterIds),
          initial_planning: pickFieldText(issue, planningIds),
          jira_updated_at: issue.fields.updated ?? null,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);

    let projectIdByJiraId = new Map<string, string>();
    if (projectRows.length > 0) {
      const { data: upsertedProjects, error } = await serviceClient
        .from("projects")
        .upsert(projectRows, { onConflict: "jira_issue_id" })
        .select("id, jira_issue_id");
      if (error) throw error;
      projectIdByJiraId = new Map((upsertedProjects ?? []).map((r) => [r.jira_issue_id, r.id]));
    }

    // 3) Atividades (Tarefas)
    let skippedTasks = 0;
    const activityRows = taskIssues
      .map((issue) => {
        const parentId = issue.fields.parent?.id;
        const projectId = parentId ? projectIdByJiraId.get(parentId) : undefined;
        if (!projectId) {
          skippedTasks += 1;
          return null;
        }
        const assigneeEmail = issue.fields.assignee?.emailAddress?.toLowerCase();
        const isDone = issue.fields.status?.statusCategory?.key === "done";
        return {
          project_id: projectId,
          jira_issue_id: issue.id,
          jira_key: issue.key,
          name: issue.fields.summary,
          assignee_profile_id: assigneeEmail ? profileByEmail.get(assigneeEmail) ?? null : null,
          jira_assignee_email: issue.fields.assignee?.emailAddress ?? null,
          jira_assignee_name: issue.fields.assignee?.displayName ?? null,
          status: issue.fields.status?.name ?? null,
          is_done: isDone,
          done_at: isDone ? issue.fields.updated ?? null : null,
          jira_created_at: issue.fields.created ?? null,
          jira_resolved_at: isDone ? resolvedAt(issue) : null,
          jira_updated_at: issue.fields.updated ?? null,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);

    if (activityRows.length > 0) {
      const { error } = await serviceClient.from("activities").upsert(activityRows, { onConflict: "jira_issue_id" });
      if (error) throw error;
    }

    const itemsSynced = workFrontRows.length + projectRows.length + activityRows.length;

    const countPopulated = (issues: JiraIssue[], ids: string[]) =>
      issues.filter((issue) => pickFieldText(issue, ids) !== null).length;

    const summary = {
      synced_at: new Date().toISOString(),
      spaces: { configured: spaces, queried: spaceRefs, unresolved: unresolvedSpaces, visible_projects: visibleProjects },
      fetched: { epics: epicIssues.length, stories: storyIssues.length, tasks: taskIssues.length },
      linked: { work_fronts: workFrontRows.length, projects: projectRows.length, activities: activityRows.length },
      skipped: { stories_without_epic: skippedStories, subtasks_without_project: skippedTasks },
      skipped_stories: skippedStoryList,
      story_types: countByIssueType(projectCandidates),
      parent_types: { stories: countByParentType(projectCandidates), tasks: countByParentType(taskIssues) },
      custom_fields: { quarter: quarterFields, initial_planning: planningFields, card_type: cardTypeFields, dev_delivered: devDateFields, error: customFieldsError },
      populated: {
        epics_quarter: countPopulated(epicIssues, quarterIds),
        epics_initial_planning: countPopulated(epicIssues, planningIds),
        stories_quarter: countPopulated(projectCandidates, quarterIds),
        stories_initial_planning: countPopulated(projectCandidates, planningIds),
      },
    };

    await serviceClient
      .from("jira_connections")
      .update({
        last_sync_at: new Date().toISOString(),
        last_sync_status: "success",
        last_sync_error: null,
        custom_fields: { quarter: quarterFields, initial_planning: planningFields },
        last_sync_summary: summary,
      })
      .eq("id", connection.id);

    await serviceClient
      .from("sync_logs")
      .update({ finished_at: new Date().toISOString(), status: "success", items_synced: itemsSynced })
      .eq("id", logRow.id);

    return jsonResponse({
      success: true,
      items_synced: itemsSynced,
      work_fronts: workFrontRows.length,
      projects: projectRows.length,
      activities: activityRows.length,
      skipped_stories_without_epic: skippedStories,
      skipped_tasks_without_project: skippedTasks,
      fetched: summary.fetched,
      parent_types: summary.parent_types,
    });
  } catch (error) {
    console.error("jira-sync error", error);
    const message = error instanceof Error ? error.message : "Erro inesperado durante a sincronização.";
    try {
      if (connectionId) {
        await serviceClient
          .from("jira_connections")
          .update({ last_sync_at: new Date().toISOString(), last_sync_status: "error", last_sync_error: message })
          .eq("id", connectionId);
      }
      if (logId) {
        await serviceClient
          .from("sync_logs")
          .update({ finished_at: new Date().toISOString(), status: "error", error_message: message })
          .eq("id", logId);
      }
    } catch (innerError) {
      console.error("jira-sync failed to record error state", innerError);
    }
    return jsonResponse({ error: message }, 500);
  }
});
