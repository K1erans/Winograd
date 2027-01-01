import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { buildProjectTree, PROJECT_PATH_SEPARATOR } from "@t3tools/shared/projectTree";

import { projectKey } from "./projectsPage.logic";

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

interface ThreadFamily {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly subProjectPaths: ReadonlyMap<ProjectId, string>;
  readonly workspaceKey: string;
}

/** Look up both the checkout and relative path by scoped id. Machines can reuse project ids. */
export function familyThreads<T extends FamilyThread>(
  threads: ReadonlyArray<T>,
  families: ReadonlyArray<ThreadFamily>,
) {
  const projects = new Map<string, { workspaceKey: string; path: string | null }>();

  for (const { environmentId, projectId, workspaceKey, subProjectPaths } of families) {
    projects.set(projectKey(environmentId, projectId), { workspaceKey, path: null });

    for (const [id, path] of subProjectPaths) {
      projects.set(projectKey(environmentId, id), { workspaceKey, path });
    }
  }

  return threads
    .flatMap((thread) => {
      if (thread.archivedAt !== null) return [];
      const owner = projects.get(projectKey(thread.environmentId, thread.projectId));

      return owner ? [{ thread, ...owner }] : [];
    })
    .sort((left, right) => right.thread.updatedAt.localeCompare(left.thread.updatedAt));
}
