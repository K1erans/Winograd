import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useGT } from "gt-react";
import { FolderInputIcon } from "lucide-react";
import { type DragEvent, type ReactNode, useState } from "react";

import { useScratchProject } from "../../hooks/useScratchProject";
import {
  isProjectDrag,
  nestTargetRejection,
  type NestTargetRejection,
  type ProjectDragPayload,
  readProjectDrag,
} from "../../projectNesting.logic";
import { readCurrentProjectDrag, useMoveProject } from "../../projectNesting";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * Nests a project dropped anywhere on this project's page. Browsers hide what is being dragged
 * until the drop, so a drag the sidebar did not name lights the page up and the drop decides.
 */
export function ProjectDropTarget(props: {
  readonly project: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const moveProject = useMoveProject();
  const [active, setActive] = useState(false);
  const target = props.project;

  const rejectionReason = (rejection: NestTargetRejection, title: string) => {
    switch (rejection) {
      case "self":
        return gt`A project can't go inside itself.`;
      case "descendant":
        return gt`${{ project: target.title }} is inside ${{ dragged: title }}.`;
      case "other-environment":
        return gt`They are on different machines.`;
      case "chats":
        return gt`Chats can't be nested.`;
      case "archived-target":
        return gt`${{ project: target.title }} is archived.`;
      case "unsupported":
      case "unknown-parent":
        return undefined;
    }
  };

  const draggedProject = (payload: ProjectDragPayload | null) =>
    payload === null
      ? undefined
      : props.projects.find(
          (candidate) =>
            candidate.environmentId === payload.environmentId && candidate.id === payload.projectId,
        );

  // "unchanged": already a direct child, so a drop does nothing.
  const refusal = (dragged: EnvironmentProject) =>
    dragged.parentProjectId === target.id
      ? "unchanged"
      : nestTargetRejection({
          project: dragged,
          target,
          projects: props.projects,
          nestingSupported: props.enabled,
          scratchWorkspaceRoot: scratchWorkspaceRootFor(dragged.environmentId),
        });

  const drop = (event: DragEvent) => {
    const dragged = draggedProject(readProjectDrag(event.dataTransfer));

    if (dragged === undefined) return;

    const rejection = refusal(dragged);

    if (rejection === "unchanged") return;

    if (rejection === null) {
      void moveProject(scopeProjectRef(dragged.environmentId, dragged.id), target.id);

      return;
    }

    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: gt`Can't move ${{ dragged: dragged.title }} into ${{ project: target.title }}`,
        description: rejectionReason(rejection, dragged.title),
      }),
    );
  };

  const onDragOver = (event: DragEvent) => {
    if (!props.enabled || !isProjectDrag(event.dataTransfer)) return;

    const known = draggedProject(readCurrentProjectDrag());

    if (known !== undefined && refusal(known) !== null) return;

    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setActive(true);
  };

  return (
    <div
      data-testid="project-page-drop-target"
      className="relative flex flex-col gap-6"
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        )
          return;
        setActive(false);
      }}
      onDrop={(event) => {
        if (!props.enabled || !isProjectDrag(event.dataTransfer)) return;
        event.preventDefault();
        setActive(false);
        drop(event);
      }}
    >
      {props.children}
      {active ? (
        <div
          aria-hidden
          className="pointer-events-none absolute -inset-3 z-30 flex flex-col items-center justify-center gap-2 rounded-xl bg-background/90 px-4 text-center text-sm ring-1 ring-inset ring-primary/70"
        >
          <FolderInputIcon className="size-5 text-muted-foreground" />
          {gt`Drop to move it into ${{ project: target.title }}`}
        </div>
      ) : null}
    </div>
  );
}
