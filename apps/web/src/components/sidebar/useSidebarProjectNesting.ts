import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useState, type DragEvent } from "react";

import { setCurrentProjectDrag, useMoveProject } from "../../projectNesting";
import {
  isProjectDrag,
  readProjectDrag,
  writeProjectDrag,
  type NestableProject,
} from "../../projectNesting.logic";
import {
  canDragProject,
  projectDropParentId,
  projectMoveOptions,
  type ProjectMoveOptions,
} from "../Sidebar.drag";

/** Native drag handlers for one drop zone; a project folder header is also a drag source. */
export interface SidebarFolderDrag {
  readonly draggable: boolean;
  readonly dropTarget: boolean;
  readonly onDragStart: (event: DragEvent<HTMLElement>) => void;
  readonly onDragEnd: () => void;
  readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
  readonly onDrop: (event: DragEvent<HTMLElement>) => void;
}

const TOP_LEVEL_ZONE = "\0top-level";

/**
 * Moving sidebar projects in the tree: by dragging one folder header onto another, or onto the
 * top-level zone shown while a sub-project is dragged, and from the project menu. Browsers hide
 * drag data until the drop, so valid targets are worked out once at drag start; a target the
 * server would refuse offers no drop.
 */
export function useSidebarProjectNesting(input: {
  readonly projects: ReadonlyArray<NestableProject>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
}) {
  const moveProject = useMoveProject();
  const [options, setOptions] = useState<ProjectMoveOptions | null>(null);
  const [overZone, setOverZone] = useState<string | null>(null);

  const nestInput = (project: NestableProject) => {
    const config = input.serverConfigs.get(project.environmentId);

    return {
      project,
      projects: input.projects,
      nestingSupported: config?.environment.capabilities.projectNesting === true,
      scratchWorkspaceRoot: config?.scratchWorkspaceRoot ?? null,
    };
  };

  const endDrag = () => {
    setCurrentProjectDrag(null);
    setOptions(null);
    setOverZone(null);
  };

  // `parentId` undefined: this zone takes no drop from the current drag.
  const dropZone = (zone: string, parentId: ProjectId | null | undefined) => ({
    dropTarget: parentId !== undefined && overZone === zone,
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (parentId === undefined || !isProjectDrag(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setOverZone(zone);
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (
        event.relatedTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)
      ) {
        return;
      }

      setOverZone((current) => (current === zone ? null : current));
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (parentId === undefined || options === null) return;
      event.preventDefault();
      const payload = readProjectDrag(event.dataTransfer);
      endDrag();

      if (
        payload?.environmentId !== options.project.environmentId ||
        payload.projectId !== options.project.id
      ) {
        return;
      }

      void moveProject(scopeProjectRef(payload.environmentId, payload.projectId), parentId);
    },
  });

  return {
    /** False for Chats and for projects on servers without nesting. */
    canMove: (project: NestableProject) => canDragProject(nestInput(project)),
    moveProject,
    /** Null unless a sub-project is being dragged. */
    topLevelZone: options?.topLevel ? dropZone(TOP_LEVEL_ZONE, null) : null,
    folderDrag: (
      group: NestableProject & {
        readonly projectKey: string;
        readonly memberProjects: ReadonlyArray<{
          readonly environmentId: EnvironmentId;
          readonly id: ProjectId;
        }>;
      },
    ): SidebarFolderDrag => ({
      draggable: canDragProject(nestInput(group)),
      onDragStart: (event) => {
        const payload = { environmentId: group.environmentId, projectId: group.id };
        writeProjectDrag(event.dataTransfer, payload);
        setCurrentProjectDrag(payload);
        setOptions(projectMoveOptions(nestInput(group)));
      },
      onDragEnd: endDrag,
      ...dropZone(
        group.projectKey,
        options === null ? undefined : projectDropParentId(options, group.memberProjects),
      ),
    }),
  };
}
