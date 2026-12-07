export interface TreeProject {
  readonly id: string;
  readonly title: string;
  readonly parentProjectId?: string | null | undefined;
}

export interface ProjectTree<P extends TreeProject> {
  readonly roots: ReadonlyArray<P>;
  readonly get: (id: string) => P | undefined;
  readonly parentOf: (id: string) => P | undefined;
  readonly childrenOf: (id: string) => ReadonlyArray<P>;
  readonly ancestors: (id: string) => ReadonlyArray<P>;
  readonly descendants: (id: string) => ReadonlyArray<P>;
  readonly depth: (id: string) => number;
  readonly path: (id: string) => ReadonlyArray<P>;
  readonly pathLabel: (id: string) => string;
  readonly subtreeMax: (id: string, valueOf: (project: P) => number) => number;
}

export type MoveRejection = "self" | "descendant" | "unknown-parent";

export const PROJECT_PATH_SEPARATOR = " / ";

const NO_PROJECTS: ReadonlyArray<never> = [];

function findCycleMembers(byId: ReadonlyMap<string, TreeProject>) {
  const settled = new Set<string>();
  const inCycle = new Set<string>();

  for (const start of byId.keys()) {
    const trail: string[] = [];
    const onTrail = new Map<string, number>();
    let id: string | undefined = start;

    while (id !== undefined && byId.has(id) && !settled.has(id)) {
      const seenAt = onTrail.get(id);

      if (seenAt !== undefined) {
        for (const member of trail.slice(seenAt)) inCycle.add(member);
        break;
      }

      onTrail.set(id, trail.length);
      trail.push(id);
      id = byId.get(id)?.parentProjectId ?? undefined;
    }

    for (const visited of trail) settled.add(visited);
  }

  return inCycle;
}

export function buildProjectTree<P extends TreeProject>(
  projects: ReadonlyArray<P>,
): ProjectTree<P> {
  // First occurrence of an id wins; later duplicates are dropped everywhere.
  const byId = new Map<string, P>();

  for (const project of projects) {
    if (!byId.has(project.id)) byId.set(project.id, project);
  }

  const inCycle = findCycleMembers(byId);
  const parentById = new Map<string, P>();
  const childrenById = new Map<string, P[]>();
  const roots: P[] = [];

  for (const project of byId.values()) {
    const parent = inCycle.has(project.id) ? undefined : byId.get(project.parentProjectId ?? "");

    if (parent === undefined) {
      roots.push(project);
      continue;
    }

    parentById.set(project.id, parent);
    const siblings = childrenById.get(parent.id);

    if (siblings === undefined) childrenById.set(parent.id, [project]);
    else siblings.push(project);
  }

  const preOrder: P[] = [];

  const positionById = new Map<
    string,
    { readonly index: number; readonly size: number; readonly depth: number }
  >();

  const visit = (project: P, depth: number) => {
    const index = preOrder.length;
    preOrder.push(project);

    for (const child of childrenById.get(project.id) ?? NO_PROJECTS) visit(child, depth + 1);
    positionById.set(project.id, { index, size: preOrder.length - index - 1, depth });
  };

  for (const root of roots) visit(root, 0);

  const descendants = (id: string) => {
    const position = positionById.get(id);

    return position === undefined
      ? NO_PROJECTS
      : preOrder.slice(position.index + 1, position.index + 1 + position.size);
  };

  const ancestors = (id: string) => {
    const chain: P[] = [];

    for (
      let parent = parentById.get(id);
      parent !== undefined;
      parent = parentById.get(parent.id)
    ) {
      chain.unshift(parent);
    }

    return chain;
  };

  const path = (id: string) => {
    const project = byId.get(id);

    return project === undefined ? NO_PROJECTS : [...ancestors(id), project];
  };

  return {
    roots,
    get: (id) => byId.get(id),
    parentOf: (id) => parentById.get(id),
    childrenOf: (id) => childrenById.get(id) ?? NO_PROJECTS,
    ancestors,
    descendants,
    depth: (id) => positionById.get(id)?.depth ?? 0,
    path,
    pathLabel: (id) =>
      path(id)
        .map((project) => project.title)
        .join(PROJECT_PATH_SEPARATOR),
    subtreeMax: (id, valueOf) => {
      const project = byId.get(id);

      if (project === undefined) return 0;

      return descendants(id).reduce(
        (max, descendant) => Math.max(max, valueOf(descendant)),
        valueOf(project),
      );
    },
  };
}

export function moveRejection<P extends TreeProject>(
  tree: ProjectTree<P>,
  projectId: string,
  parentId: string | null,
): MoveRejection | null {
  if (parentId === null) return null;

  if (parentId === projectId) return "self";

  if (tree.get(parentId) === undefined) return "unknown-parent";

  if (tree.ancestors(parentId).some((ancestor) => ancestor.id === projectId)) return "descendant";

  return null;
}
