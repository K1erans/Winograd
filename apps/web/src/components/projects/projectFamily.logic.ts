import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { buildProjectTree, PROJECT_PATH_SEPARATOR } from "@t3tools/shared/projectTree";

interface FamilyProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
  readonly parentProjectId?: ProjectId | null | undefined;
  readonly archivedAt?: string | null | undefined;
}

export interface ProjectFamily<P extends FamilyProject> {
  /** Outermost first. */
  readonly ancestors: ReadonlyArray<P>;
  /** Live direct sub-projects. */
  readonly children: ReadonlyArray<P>;
  /** Every live sub-project at any depth, with its path below this project ("CO510 / Assignment 2"). */
  readonly subProjectPaths: ReadonlyMap<ProjectId, string>;
}

export function projectFamily<P extends FamilyProject>(
  projects: ReadonlyArray<P>,
  environmentId: EnvironmentId,
  projectId: ProjectId,
): ProjectFamily<P> {
  const tree = buildProjectTree(
    projects.filter((project) => project.environmentId === environmentId),
  );

  const ancestors = tree.ancestors(projectId);
  const subProjectPaths = new Map<ProjectId, string>();

  for (const descendant of tree.descendants(projectId)) {
    if (descendant.archivedAt != null) continue;

    const below = tree
      .path(descendant.id)
      .slice(ancestors.length + 1)
      .map((project) => project.title);

    subProjectPaths.set(descendant.id, below.join(PROJECT_PATH_SEPARATOR));
  }

  return {
    ancestors,
    children: tree.childrenOf(projectId).filter((child) => child.archivedAt == null),
    subProjectPaths,
  };
}

interface FamilyThread {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

/** Live threads of the project and its live sub-projects, newest first. */
export function familyThreads<T extends FamilyThread>(
  threads: ReadonlyArray<T>,
  family: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly subProjectPaths: ReadonlyMap<ProjectId, string>;
  },
): ReadonlyArray<T> {
  return threads
    .filter(
      (thread) =>
        thread.environmentId === family.environmentId &&
        thread.archivedAt === null &&
        (thread.projectId === family.projectId || family.subProjectPaths.has(thread.projectId)),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/** Each thread with its sub-project's path, or null for the project's own. */
export function projectThreadRows<T extends { readonly projectId: ProjectId }>(
  threads: ReadonlyArray<T>,
  options: {
    readonly subProjectPaths: ReadonlyMap<ProjectId, string>;
    readonly includeSubProjects: boolean;
  },
): ReadonlyArray<{ readonly thread: T; readonly path: string | null }> {
  return threads.flatMap((thread): ReadonlyArray<{ thread: T; path: string | null }> => {
    const path = options.subProjectPaths.get(thread.projectId);

    if (path === undefined) return [{ thread, path: null }];

    return options.includeSubProjects ? [{ thread, path }] : [];
  });
}
