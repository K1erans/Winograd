import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { scheduledTaskProjectIds, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { msg, part, plural, type Msg } from "gt-i18n";

export function scheduledTaskProjectKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): string {
  return `${environmentId}:${projectId}`;
}

export function toggleScheduledTaskProjectId(
  current: ReadonlyArray<ProjectId>,
  projectId: ProjectId,
): ReadonlyArray<ProjectId> {
  return current.includes(projectId)
    ? current.filter((id) => id !== projectId)
    : [...current, projectId];
}

export function normalizeScheduledTaskDraftProjectIds(
  projectIds: ReadonlyArray<ProjectId>,
): ReadonlyArray<ProjectId> {
  const seen = new Set<ProjectId>();
  const normalized: ProjectId[] = [];
  for (const id of projectIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

export function matchesScheduledTaskProjectFilter(
  task: Pick<ScheduledTask, "projectId" | "projectIds">,
  environmentId: EnvironmentId,
  selectedKeys: ReadonlySet<string>,
): boolean {
  if (selectedKeys.size === 0) return true;
  return scheduledTaskProjectIds(task).some((projectId) =>
    selectedKeys.has(scheduledTaskProjectKey(environmentId, projectId)),
  );
}

/** Concise label for a schedule's target projects across web and mobile surfaces. */
export function scheduledTaskProjectsLabel(
  projectIds: ReadonlyArray<ProjectId>,
  projectsById: ReadonlyMap<ProjectId, { readonly title: string }>,
  resolve: (value: string | Msg) => string,
): string {
  const titles = projectIds
    .map((id) => projectsById.get(id)?.title)
    .filter((title): title is string => title !== undefined);
  if (titles.length === 0) {
    const count = projectIds.length;
    if (count === 0) return "";
    return resolve(
      msg`${plural({ count }, { one: part`${{ count }} project`, other: part`${{ count }} projects` })}`,
    );
  }
  if (titles.length === 1) return titles[0]!;
  if (titles.length === 2 && projectIds.length === 2) return `${titles[0]}, ${titles[1]}`;
  const remaining = projectIds.length - 1;
  return resolve(msg`${{ first: titles[0]! }} +${{ count: remaining }}`);
}
