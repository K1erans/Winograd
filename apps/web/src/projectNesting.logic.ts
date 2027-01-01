import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { buildProjectTree, moveRejection, type MoveRejection } from "@t3tools/shared/projectTree";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const PROJECT_DRAG_TYPE = "application/x-t3code-project";

const ProjectDragPayload = Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId });

export type ProjectDragPayload = typeof ProjectDragPayload.Type;

const ProjectDragJson = Schema.fromJsonString(ProjectDragPayload);
const decodeProjectDrag = Schema.decodeUnknownOption(ProjectDragJson);
const encodeProjectDrag = Schema.encodeSync(ProjectDragJson);

export function writeProjectDrag(
  dataTransfer: Pick<DataTransfer, "setData" | "effectAllowed">,
  payload: ProjectDragPayload,
) {
  dataTransfer.setData(PROJECT_DRAG_TYPE, encodeProjectDrag(payload));
  dataTransfer.effectAllowed = "move";
}

/** Null for anything that is not a well-formed project drag. Data is only readable on drop. */
export function readProjectDrag(dataTransfer: Pick<DataTransfer, "getData">) {
  return Option.getOrNull(decodeProjectDrag(dataTransfer.getData(PROJECT_DRAG_TYPE)));
}

/** Usable during dragover, when browsers hide the data and show only its types. */
export function isProjectDrag(dataTransfer: { readonly types: ReadonlyArray<string> }) {
  return dataTransfer.types.includes(PROJECT_DRAG_TYPE);
}

export type NestableProject = Pick<
  EnvironmentProject,
  | "environmentId"
  | "id"
  | "title"
  | "workspaceRoot"
  | "isScratch"
  | "parentProjectId"
  | "archivedAt"
>;

export type NestTargetRejection =
  | MoveRejection
  | "unsupported"
  | "chats"
  | "other-environment"
  | "archived-target";

/**
 * Why `project` cannot move into `target` (null = the top level), or null when it can.
 * `projects` is the client's project list; only the project's environment is read.
 */
export function nestTargetRejection(input: {
  readonly project: NestableProject;
  readonly target: NestableProject | null;
  readonly projects: ReadonlyArray<NestableProject>;
  readonly nestingSupported: boolean;
  readonly scratchWorkspaceRoot: string | null;
}): NestTargetRejection | null {
  const { project, target } = input;

  if (!input.nestingSupported) return "unsupported";

  if (isScratchProject(project, input.scratchWorkspaceRoot)) return "chats";

  if (target === null) return null;

  return (
    nestTargetConflict(project, target, input.scratchWorkspaceRoot) ??
    moveRejection(environmentProjectTree(input.projects, project), project.id, target.id)
  );
}

/** The checks on `target` alone; where it sits in the tree is `moveRejection`'s part. */
export function nestTargetConflict(
  project: NestableProject,
  target: NestableProject,
  scratchWorkspaceRoot: string | null,
): NestTargetRejection | null {
  if (target.environmentId !== project.environmentId) return "other-environment";

  if (isScratchProject(target, scratchWorkspaceRoot)) return "chats";

  if (target.archivedAt != null) return "archived-target";

  return null;
}

export function environmentProjectTree<P extends NestableProject>(
  projects: ReadonlyArray<P>,
  project: Pick<NestableProject, "environmentId">,
) {
  return buildProjectTree(
    projects.filter((candidate) => candidate.environmentId === project.environmentId),
  );
}

/** The project's path within its environment, or `title` when the list does not hold it. */
export function projectPathLabel(
  projects: ReadonlyArray<NestableProject>,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  title: string,
) {
  const tree = environmentProjectTree(projects, { environmentId });

  return tree.get(projectId) === undefined ? title : tree.pathLabel(projectId);
}
