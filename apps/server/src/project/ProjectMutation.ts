import type { ProjectMutation } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";
import type * as Types from "effect/Types";

import type { ProjectCloneTracker } from "./ProjectCloneTracker.ts";
import type { ProjectService } from "./ProjectService.ts";

type ProjectMutations = Pick<ProjectService["Service"], "create" | "delete" | "update">;

export const projectMutationOperation = Effect.fn("projectMutationOperation")(function* (
  projects: ProjectMutations,
  mutation: ProjectMutation,
) {
  switch (mutation.type) {
    case "project.create": {
      const input: Types.Mutable<Parameters<ProjectMutations["create"]>[0]> = {
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        title: mutation.title,
        workspaceRoot: mutation.workspaceRoot,
      };

      if (mutation.createWorkspaceRootIfMissing !== undefined) {
        input.createWorkspaceRootIfMissing = mutation.createWorkspaceRootIfMissing;
      }

      if (mutation.defaultModelSelection !== undefined) {
        input.defaultModelSelection = mutation.defaultModelSelection;
      }

      if (mutation.scripts !== undefined) input.scripts = mutation.scripts;

      if (mutation.trackedFolders !== undefined) input.trackedFolders = mutation.trackedFolders;

      if (mutation.parentProjectId !== undefined) input.parentProjectId = mutation.parentProjectId;

      return yield* projects.create(input);
    }

    case "project.update": {
      const input: Types.Mutable<Parameters<ProjectMutations["update"]>[0]> = {
        commandId: mutation.commandId,
        projectId: mutation.projectId,
      };

      if (mutation.title !== undefined) input.title = mutation.title;

      if (mutation.workspaceRoot !== undefined) input.workspaceRoot = mutation.workspaceRoot;

      if (mutation.defaultModelSelection !== undefined) {
        input.defaultModelSelection = mutation.defaultModelSelection;
      }

      if (mutation.autoPull !== undefined) input.autoPull = mutation.autoPull;

      if (mutation.projectIcon !== undefined) input.projectIcon = mutation.projectIcon;

      if (mutation.faviconPath !== undefined) input.faviconPath = mutation.faviconPath;

      if (mutation.defaultThreadEnvMode !== undefined) {
        input.defaultThreadEnvMode = mutation.defaultThreadEnvMode;
      }

      if (mutation.scripts !== undefined) input.scripts = mutation.scripts;

      if (mutation.trackedFolders !== undefined) input.trackedFolders = mutation.trackedFolders;

      if (mutation.parentProjectId !== undefined) input.parentProjectId = mutation.parentProjectId;

      if (mutation.trackFolders !== undefined) input.trackFolders = mutation.trackFolders;

      if (mutation.untrackFolders !== undefined) input.untrackFolders = mutation.untrackFolders;

      if (mutation.pinned !== undefined) input.pinned = mutation.pinned;

      if (mutation.archived !== undefined) input.archived = mutation.archived;

      return yield* projects.update(input);
    }

    case "project.delete":
      return yield* projects.delete({
        commandId: mutation.commandId,
        projectId: mutation.projectId,
        ...(mutation.force === undefined ? {} : { force: mutation.force }),
        ...(mutation.expectedThreadIds === undefined
          ? {}
          : { expectedThreadIds: mutation.expectedThreadIds }),
        ...(mutation.snapshotSequence === undefined
          ? {}
          : { snapshotSequence: mutation.snapshotSequence }),
      });
  }
});

// A disconnect after deletion commits must not leave the in-memory clone record behind.
export const mutateProjectWithClone = Effect.fn("mutateProjectWithClone")(function* (
  projects: ProjectMutations,
  clones: Pick<ProjectCloneTracker["Service"], "discard">,
  mutation: ProjectMutation,
) {
  if (mutation.type !== "project.delete")
    return yield* projectMutationOperation(projects, mutation);

  return yield* projectMutationOperation(projects, mutation).pipe(
    Effect.tap(() => clones.discard(mutation.projectId)),
    Effect.uninterruptible,
  );
});
