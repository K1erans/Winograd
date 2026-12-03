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
import * as Option from "effect/Option";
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

export const resolveOptionalFilter = (
  resolver: Option.Option<LocalMirrorProjectFilterResolver["Service"]>,
  workspaceRoot: string,
  explicit?: LocalMirrorFilterOverrides,
) =>
  explicit !== undefined
    ? Effect.succeed(normalizeLocalMirrorFilterOverrides(explicit))
    : Option.isSome(resolver)
      ? resolver.value.resolveForWorkspace(workspaceRoot)
      : Effect.succeed(DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const sql = yield* SqlClient.SqlClient;

  const realPath = (p: string) => {
    const r = path.resolve(p);

    return fs.realPath(r).pipe(Effect.orElseSucceed(() => r));
  };

  const resolveForWorkspace: LocalMirrorProjectFilterResolver["Service"]["resolveForWorkspace"] =
    Effect.fn("LocalMirrorProjectFilterResolver.resolveForWorkspace")(function* (workspaceRoot) {
      const serverSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));

      if (!serverSettings) return DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES;
      const targetReal = yield* realPath(workspaceRoot);
      const projects = yield* projectStore.listShells().pipe(Effect.orElseSucceed(() => []));

      const projectReals = yield* Effect.forEach(projects, (p) =>
        realPath(p.workspaceRoot).pipe(Effect.map((real) => ({ p, real }))),
      );

      let matched: ProjectId | null = projectReals.find((x) => x.real === targetReal)?.p.id ?? null;

      if (!matched) {
        outer: for (const { p } of projectReals)
          for (const f of p.trackedFolders ?? [])
            if ((yield* realPath(f.path)) === targetReal) {
              matched = p.id;
              break outer;
            }
      }

      if (!matched) {
        const wts = yield* sql<{ readonly worktreePath: string; readonly projectId: ProjectId }>`
          SELECT DISTINCT json_extract(payload_json, '$.worktreePath') AS "worktreePath", project_id AS "projectId"
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.orElseSucceed(() => []),
        );

        for (const row of wts)
          if (
            path.isAbsolute(row.worktreePath) &&
            (yield* realPath(row.worktreePath)) === targetReal
          ) {
            matched = row.projectId;
            break;
          }
      }

      if (!matched)
        matched =
          projectReals.find((x) => KnownWorkspaces.isWithinRoot(path, targetReal, x.real))?.p.id ??
          null;

      return normalizeLocalMirrorFilterOverrides(
        resolveProjectSettings(serverSettings, matched).settings.localMirrorFilter,
      );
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
  const norm = normalizeLocalMirrorFilterOverrides(filter);

  return Layer.succeed(
    LocalMirrorProjectFilterResolver,
    LocalMirrorProjectFilterResolver.of({
      resolveForWorkspace: Effect.fn("LocalMirrorProjectFilterResolver.resolveForWorkspace")(() =>
        Effect.succeed(norm),
      ),
    }),
  );
};
