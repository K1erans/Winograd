import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { buildProjectTree } from "@t3tools/shared/projectTree";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";

export function projectWorkspaces(group: SidebarProjectSnapshot) {
  const members = group.memberProjects.filter((member) => member.archivedAt == null);

  return members.map((member) => {
    const machine = member.environmentLabel || member.environmentId;

    const duplicate = members.some(
      (other) => other !== member && (other.environmentLabel || other.environmentId) === machine,
    );

    return {
      project: member,
      key: member.physicalProjectKey,
      label: duplicate ? `${machine} · ${member.workspaceRoot}` : machine,
    };
  });
}

export type ProjectWorkspace = ReturnType<typeof projectWorkspaces>[number];

export type ProjectsSort = "activity" | "name" | "created";

export interface ProjectCardSource {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly parentProjectId?: ProjectId | null | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt?: string | null | undefined;
}

export interface ThreadActivitySource {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly updatedAt: string;
}

export const projectKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  `${environmentId}\u0000${projectId}`;

/** The newest thread update in each project, which says more about use than the project's own row. */
export function latestThreadActivity(
  threads: ReadonlyArray<ThreadActivitySource>,
): ReadonlyMap<string, string> {
  const latest = new Map<string, string>();

  for (const thread of threads) {
    const key = projectKey(thread.environmentId, thread.projectId);
    const current = latest.get(key);

    if (current === undefined || thread.updatedAt > current) latest.set(key, thread.updatedAt);
  }

  return latest;
}

/** How many threads each project has, keyed like `latestThreadActivity`. */
export function threadCountByProject(
  threads: ReadonlyArray<ThreadActivitySource>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();

  for (const thread of threads) {
    const key = projectKey(thread.environmentId, thread.projectId);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return counts;
}

export const projectCountKey = (project: Pick<ProjectCardSource, "environmentId" | "id">) =>
  projectKey(project.environmentId, project.id);

/**
 * Thread counts and newest activity over each project and its live sub-projects, keyed like
 * `latestThreadActivity`, plus the path of every project that has a parent.
 */
export function projectTreeStats(
  projects: ReadonlyArray<ProjectCardSource>,
  threads: ReadonlyArray<ThreadActivitySource>,
) {
  const ownActivity = latestThreadActivity(threads);
  const ownCounts = threadCountByProject(threads);
  const activity = new Map<string, string>();
  const threadCounts = new Map<string, number>();
  const pathLabels = new Map<string, string>();

  for (const environmentId of new Set(projects.map((project) => project.environmentId))) {
    const members = projects.filter((project) => project.environmentId === environmentId);
    const tree = buildProjectTree(members);

    for (const project of members) {
      const key = projectCountKey(project);

      const subtree = [
        project,
        ...tree.descendants(project.id).filter((descendant) => descendant.archivedAt == null),
      ];

      if (tree.depth(project.id) > 0) pathLabels.set(key, tree.pathLabel(project.id));

      for (const member of subtree) {
        const memberKey = projectCountKey(member);
        const latest = ownActivity.get(memberKey);
        const current = activity.get(key);

        if (latest !== undefined && (current === undefined || latest > current)) {
          activity.set(key, latest);
        }

        const count = ownCounts.get(memberKey);

        if (count !== undefined) threadCounts.set(key, (threadCounts.get(key) ?? 0) + count);
      }
    }
  }

  return { activity, threadCounts, pathLabels };
}

function projectLastActivity(
  project: ProjectCardSource,
  activity: ReadonlyMap<string, string>,
): string {
  const thread = activity.get(projectKey(project.environmentId, project.id));

  return thread !== undefined && thread > project.updatedAt ? thread : project.updatedAt;
}

export function projectGroupCard(
  group: SidebarProjectSnapshot,
  stats: ReturnType<typeof projectTreeStats>,
) {
  const workspaces = projectWorkspaces(group).map((workspace) => ({
    ...workspace,
    threadCount: stats.threadCounts.get(projectCountKey(workspace.project)) ?? 0,
  }));

  let updatedAt = group.updatedAt;
  let createdAt = group.createdAt;
  let threadCount = 0;

  for (const workspace of workspaces) {
    const activity = projectLastActivity(workspace.project, stats.activity);

    if (activity > updatedAt) updatedAt = activity;

    if (workspace.project.createdAt < createdAt) createdAt = workspace.project.createdAt;
    threadCount += workspace.threadCount;
  }

  return {
    ...group,
    title: workspaces.length > 1 ? group.displayName : group.title,
    aliases: workspaces.map(({ project }) => project.title),
    createdAt,
    updatedAt,
    workspaces,
    threadCount,
  };
}

type ProjectCard<Project> = { readonly project: Project; readonly lastActivity: string };

const PROJECT_ORDER: Record<
  ProjectsSort,
  (left: ProjectCard<ProjectCardSource>, right: ProjectCard<ProjectCardSource>) => number
> = {
  activity: (left, right) => right.lastActivity.localeCompare(left.lastActivity),
  name: (left, right) => left.project.title.localeCompare(right.project.title),
  created: (left, right) => right.project.createdAt.localeCompare(left.project.createdAt),
};

export function visibleProjectCards<Project extends ProjectCardSource>(
  projects: ReadonlyArray<Project>,
  options: {
    readonly query: string;
    readonly sort: ProjectsSort;
    readonly activity: ReadonlyMap<string, string>;
    readonly isHidden: (project: Project) => boolean;
  },
): ReadonlyArray<ProjectCard<Project>> {
  const query = options.query.trim().toLocaleLowerCase();

  return projects
    .flatMap((project) => {
      if (project.archivedAt != null || options.isHidden(project)) return [];

      if (
        query &&
        ![project.title, ...(project.aliases ?? [])].some((title) =>
          title.toLocaleLowerCase().includes(query),
        )
      )
        return [];

      return [{ project, lastActivity: projectLastActivity(project, options.activity) }];
    })
    .toSorted(PROJECT_ORDER[options.sort]);
}

/** "24 Nov" this year, "24 Nov 2025" before it. */
export function projectDateLabel(isoDate: string, locale: string, now = new Date()): string {
  const date = new Date(isoDate);

  if (Number.isNaN(date.getTime())) return "";

  const format: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" };

  if (date.getFullYear() !== now.getFullYear()) format.year = "numeric";

  return new Intl.DateTimeFormat(locale, format).format(date);
}
