import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Predicate from "effect/Predicate";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "./components/ui/toast";
import { checkProjectAccess, reportProjectFailure } from "./hooks/useProjectGroupUpdate";
import type { ProjectDragPayload } from "./projectNesting.logic";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { useServerConfigs } from "./state/entities";
import { projectEnvironment } from "./state/projects";
import { useAtomCommand } from "./state/use-atom-command";
import { useOrchestrationCommand } from "./state/use-orchestration-command";

/** Older servers drop `parentProjectId`, so their projects offer no nesting. */
export function useProjectNestingSupported(environmentId: EnvironmentId) {
  return useServerConfigs().get(environmentId)?.environment.capabilities.projectNesting === true;
}

/** Moves a project into another one, or to the top level with null. Resolves true once moved. */
export function useMoveProject() {
  const m = useMessages();
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });

  return async (projectRef: ScopedProjectRef, parentProjectId: ProjectId | null) => {
    const failureTitle = m(msg("Could not move the project"));

    const denied = checkProjectAccess(
      [
        {
          environmentId: projectRef.environmentId,
          id: projectRef.projectId,
          environmentLabel: null,
        },
      ],
      failureTitle,
      m,
    );

    if (denied) return false;

    const result = await updateProject({
      environmentId: projectRef.environmentId,
      input: { projectId: projectRef.projectId, parentProjectId },
    });

    reportProjectFailure(failureTitle, result, m);

    return !Predicate.isTagged(result, "Failure");
  };
}

/** Creates a project in a folder inside its parent's. Resolves its id, or null on failure. */
export function useCreateSubProject() {
  const m = useMessages();
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });

  return async (environmentId: EnvironmentId, parentProjectId: ProjectId, name: string) => {
    const result = await createNew({
      environmentId,
      input: { name: name.trim(), parentProjectId },
    });

    if (Predicate.isTagged(result, "Failure")) {
      reportProjectFailure(m(msg("Could not create the sub-project")), result, m);

      return null;
    }

    const { projectId, workspaceRoot, commitError } = result.value;

    if (commitError !== undefined) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg`Created ${{ name: name.trim() }} without a first commit`),
          description: m(
            msg`${{ error: commitError }} The project is in ${{ path: workspaceRoot }}.`,
          ),
        }),
      );
    }

    return projectId;
  };
}

let currentProjectDrag: ProjectDragPayload | null = null;

/** Set by the sidebar for its own project drags: drop zones elsewhere can judge them in dragover. */
export function setCurrentProjectDrag(payload: ProjectDragPayload | null) {
  currentProjectDrag = payload;
}

export function readCurrentProjectDrag() {
  return currentProjectDrag;
}

export interface ProjectNestingDialogRequest {
  readonly kind: "new-sub-project" | "move-into";
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

const projectNestingDialogAtom = Atom.make<ProjectNestingDialogRequest | null>(null).pipe(
  Atom.keepAlive,
);

export function openProjectNestingDialog(request: ProjectNestingDialogRequest) {
  appAtomRegistry.set(projectNestingDialogAtom, request);
}

export function closeProjectNestingDialog() {
  appAtomRegistry.set(projectNestingDialogAtom, null);
}

export function useProjectNestingDialog() {
  return useAtomValue(projectNestingDialogAtom);
}
