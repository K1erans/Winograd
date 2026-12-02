import {
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  type LocalMirrorFilterOverrides,
  type ProjectId,
} from "@t3tools/contracts";
import { normalizeLocalMirrorFilterOverrides } from "@t3tools/shared/localMirrorFilter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";

export class LocalMirrorProjectFilterResolver extends Context.Service<
  LocalMirrorProjectFilterResolver,
  {
    readonly resolveForWorkspace: (
      workspaceRoot: string,
    ) => Effect.Effect<LocalMirrorFilterOverrides>;
  }
>()("wino/localMirror/LocalMirrorProjectFilterResolver") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const sql = yield* SqlClient.SqlClient;

  const resolveRealPath = (candidate: string) => {
    const resolved = path.resolve(candidate);

    return fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  };

  const resolveForWorkspace: LocalMirrorProjectFilterResolver["Service"]["resolveForWorkspace"] =
    Effect.fn("LocalMirrorProjectFilterResolver.resolveForWorkspace")(function* (workspaceRoot) {
      const serverSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));

      if (serverSettings === null) return DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES;

      const targetReal = yield* resolveRealPath(workspaceRoot);
      const projects = yield* projectStore.listShells().pipe(Effect.orElseSucceed(() => []));

      let matchedProjectId: ProjectId | null = null;

      // 1. Direct match on a project's workspaceRoot.
      for (const project of projects) {
        const projectReal = yield* resolveRealPath(project.workspaceRoot);

        if (projectReal === targetReal) {
          matchedProjectId = project.id;
          break;
        }
      }

      // 2. Match on tracked folders.
      if (matchedProjectId === null) {
        for (const project of projects) {
          for (const folder of project.trackedFolders ?? []) {
            const folderReal = yield* resolveRealPath(folder.path);

            if (folderReal === targetReal) {
              matchedProjectId = project.id;
              break;
            }
          }

          if (matchedProjectId !== null) break;
        }
      }

      // 3. Match on thread worktree paths belonging to a project.
      if (matchedProjectId === null) {
        const worktrees = yield* sql<{
          readonly worktreePath: string;
          readonly projectId: ProjectId;
        }>`
          SELECT DISTINCT
            json_extract(payload_json, '$.worktreePath') AS "worktreePath",
            project_id AS "projectId"
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed(() => []),
        );

        for (const row of worktrees) {
          if (!path.isAbsolute(row.worktreePath)) continue;
          const wtReal = yield* resolveRealPath(row.worktreePath);

          if (wtReal === targetReal) {
            matchedProjectId = row.projectId;
            break;
          }
        }
      }

      // 4. Fallback: workspaceRoot contained within a registered project's workspaceRoot.
      if (matchedProjectId === null) {
        for (const project of projects) {
          const projectReal = yield* resolveRealPath(project.workspaceRoot);

          if (KnownWorkspaces.isWithinRoot(path, targetReal, projectReal)) {
            matchedProjectId = project.id;
            break;
          }
        }
      }

      const resolved = resolveProjectSettings(serverSettings, matchedProjectId);

      return normalizeLocalMirrorFilterOverrides(resolved.settings.localMirrorFilter);
    });

  return LocalMirrorProjectFilterResolver.of({ resolveForWorkspace });
});

export const layer = Layer.effect(LocalMirrorProjectFilterResolver, make);

export const layerEmpty = Layer.succeed(
  LocalMirrorProjectFilterResolver,
  LocalMirrorProjectFilterResolver.of({
    resolveForWorkspace: Effect.fn("LocalMirrorProjectFilterResolver.resolveForWorkspace")(() =>
      Effect.succeed(DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES),
    ),
  }),
);

export const layerStatic = (filter: LocalMirrorFilterOverrides) => {
  const normalized = normalizeLocalMirrorFilterOverrides(filter);

  return Layer.succeed(
    LocalMirrorProjectFilterResolver,
    LocalMirrorProjectFilterResolver.of({
      resolveForWorkspace: Effect.fn("LocalMirrorProjectFilterResolver.resolveForWorkspace")(() =>
        Effect.succeed(normalized),
      ),
    }),
  );
};
