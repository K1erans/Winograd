// @effect-diagnostics nodeBuiltinImport:off - Needs O_NOFOLLOW/O_NONBLOCK open flags, lstat, readlink, and case-preserving realpath.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Types from "effect/Types";

import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const WINDOWS_GIT_SHORT_NAME = /^GIT~\d+$/;

/**
 * Matches VCS metadata directory/file names hard-blocked in Local Mirror, including
 * Windows NTFS 8.3 short-name aliases (`GIT~1`), trailing dots/spaces, and ADS `:stream` suffixes.
 */
export function isBlockedVcsSegment(segment: string): boolean {
  const candidates = [segment, segment.normalize("NFC")];

  for (const candidate of candidates) {
    const base = (candidate.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();

    if (base === ".GIT" || base === ".HG" || base === ".SVN" || WINDOWS_GIT_SHORT_NAME.test(base)) {
      return true;
    }
  }

  return false;
}

export const LocalMirrorPathBlockedReason = Schema.Literals([
  "invalid_path",
  "path_traversal",
  "symlink_escape",
  "dangling_symlink",
  "symlink_not_allowed",
  "vcs_metadata",
  "server_internal_path",
  "not_regular_file",
]);

export type LocalMirrorPathBlockedReason = typeof LocalMirrorPathBlockedReason.Type;

export class LocalMirrorWorkspaceUnauthorizedError extends Schema.TaggedError<LocalMirrorWorkspaceUnauthorizedError>()(
  "LocalMirrorWorkspaceUnauthorizedError",
  {
    workspaceRoot: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Workspace root '${this.workspaceRoot}' is not authorized for Local Mirror access.`;
  }
}

export class LocalMirrorPathBlockedError extends Schema.TaggedError<LocalMirrorPathBlockedError>()(
  "LocalMirrorPathBlockedError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    reason: LocalMirrorPathBlockedReason,
  },
) {
  override get message(): string {
    return `Local Mirror blocked path '${this.relativePath}' in '${this.workspaceRoot}' (${this.reason}).`;
  }
}

export class LocalMirrorFileNotFoundError extends Schema.TaggedError<LocalMirrorFileNotFoundError>()(
  "LocalMirrorFileNotFoundError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
  },
) {
  override get message(): string {
    return `Local Mirror path '${this.relativePath}' does not exist in '${this.workspaceRoot}'.`;
  }
}

export class LocalMirrorFenceOperationError extends Schema.TaggedError<LocalMirrorFenceOperationError>()(
  "LocalMirrorFenceOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    operation: Schema.Literals(["realpath", "lstat", "readlink", "open", "stat", "close"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Local Mirror filesystem operation '${this.operation}' failed for '${this.relativePath}' in '${this.workspaceRoot}'.`;
  }
}

export type LocalMirrorFenceError =
  | LocalMirrorWorkspaceUnauthorizedError
  | LocalMirrorPathBlockedError
  | LocalMirrorFileNotFoundError
  | LocalMirrorFenceOperationError;

export interface AuthorizedWorkspaceRoot {
  readonly workspaceRoot: string;
  readonly realWorkspaceRoot: string;
}

export interface FencedWorkspacePath {
  readonly workspaceRoot: string;
  readonly realWorkspaceRoot: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly realPath: string;
  readonly isSymlink: boolean;
  readonly symlinkTarget?: string;
}

export interface OpenedFencedFile {
  readonly path: FencedWorkspacePath;
  readonly handle: NodeFSP.FileHandle;
  readonly stat: NodeFS.Stats;
}

export type LocalMirrorResolveMode = "read" | "write" | "stat";

export class LocalMirrorWorkspaceFence extends Context.Service<
  LocalMirrorWorkspaceFence,
  {
    readonly authorizeWorkspaceRoot: (
      workspaceRoot: string,
    ) => Effect.Effect<
      AuthorizedWorkspaceRoot,
      LocalMirrorWorkspaceUnauthorizedError | LocalMirrorFenceOperationError
    >;
    readonly resolvePath: (input: {
      readonly workspaceRoot: string;
      readonly relativePath: string;
      readonly mode: LocalMirrorResolveMode;
    }) => Effect.Effect<FencedWorkspacePath, LocalMirrorFenceError>;
    readonly openFile: (input: {
      readonly workspaceRoot: string;
      readonly relativePath: string;
      readonly mode: "read" | "write";
    }) => Effect.Effect<OpenedFencedFile, LocalMirrorFenceError, Scope.Scope>;
  }
>()("wino/localMirror/LocalMirrorWorkspaceFence") {}

function errnoCode(cause: unknown): string | undefined {
  return Predicate.isObject(cause) && "code" in cause && Predicate.isString(cause.code)
    ? cause.code
    : undefined;
}

function validateLexicalRelativePath(relativePath: string):
  | { readonly ok: true; readonly segments: ReadonlyArray<string> }
  | {
      readonly ok: false;
      readonly reason: "invalid_path" | "path_traversal" | "vcs_metadata";
    } {
  if (relativePath.length === 0 || relativePath.includes("\0")) {
    return { ok: false, reason: "invalid_path" };
  }

  if (
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX.test(relativePath) ||
    isNetworkPath(relativePath)
  ) {
    return { ok: false, reason: "path_traversal" };
  }

  // Inspect both `/` and `\` segments first so backslash traversal/VCS bypasses get precise reasons.
  const crossPlatformSegments = relativePath.split(/[\\/]/);

  for (const segment of crossPlatformSegments) {
    if (segment === "..") {
      return { ok: false, reason: "path_traversal" };
    }

    if (segment.length > 0 && isBlockedVcsSegment(segment)) {
      return { ok: false, reason: "vcs_metadata" };
    }
  }

  if (relativePath.includes("\\")) {
    return { ok: false, reason: "invalid_path" };
  }

  const segments = relativePath.split("/");

  for (const segment of segments) {
    if (segment.length === 0 || segment === ".") {
      return { ok: false, reason: "invalid_path" };
    }
  }

  return { ok: true, segments };
}

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const serverInternalPaths = yield* ServerInternalPaths.ServerInternalPaths;

  // Detects `.git`/`.hg`/`.svn`/`GIT~1` path segments and renamed bare Git repositories
  // whose config/hooks could escalate `filesystem:write` to code execution.
  const isInBlockedVcsPath = async (
    absolutePath: string,
    includeSelfAsDirectory: boolean,
    stopAtDir?: string,
  ): Promise<boolean> => {
    const rawSegments = absolutePath.split(path.sep).filter((segment) => segment.length > 0);

    if (rawSegments.some(isBlockedVcsSegment)) return true;

    let folder = includeSelfAsDirectory ? absolutePath : path.dirname(absolutePath);

    // When bounded by an already-verified workspace root, check all intermediate folders in one batch.
    if (stopAtDir !== undefined) {
      const folders: string[] = [];

      while (folder !== stopAtDir) {
        folders.push(folder);
        const parent = path.dirname(folder);

        if (parent === folder) break;
        folder = parent;
      }

      if (folders.length === 0) return false;

      const checks = await Promise.all(
        folders.map(async (dir) => {
          const [head, commondir, objects, refs, dotGit] = await Promise.all(
            ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
              NodeFSP.lstat(path.join(dir, name)).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
                throw error;
              }),
            ),
          );

          return {
            isBare: Boolean(head && (commondir || (objects && refs))),
            isWorktreeRoot: Boolean(dotGit?.isFile() || dotGit?.isDirectory()),
          };
        }),
      );

      for (const check of checks) {
        if (check.isBare) return true;

        if (check.isWorktreeRoot) return false;
      }

      return false;
    }

    while (true) {
      const [head, commondir, objects, refs, dotGit] = await Promise.all(
        ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
          NodeFSP.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          }),
        ),
      );

      if (head && (commondir || (objects && refs))) return true;

      // Normal git repos (`.git/` dir) and linked worktrees (`.git` pointer file) are working trees,
      // not bare repos; stop walking upward once we reach their root.
      if (dotGit?.isFile() || dotGit?.isDirectory()) return false;

      const parent = path.dirname(folder);

      if (parent === folder) return false;
      folder = parent;
    }
  };

  const checkBlockedVcs =
    /* Shares the caller's fencing span. */
    Effect.fnUntraced(function* (input: {
      readonly workspaceRoot: string;
      readonly relativePath: string;
      readonly checkedPath: string;
      readonly includeSelfAsDirectory: boolean;
      readonly stopAtDir?: string;
    }) {
      return yield* Effect.tryPromise({
        try: () =>
          isInBlockedVcsPath(input.checkedPath, input.includeSelfAsDirectory, input.stopAtDir),
        catch: (cause) =>
          new LocalMirrorFenceOperationError({
            workspaceRoot: input.workspaceRoot,
            relativePath: input.relativePath,
            operation: "lstat",
            cause,
          }),
      });
    });

  const authorizeWorkspaceRoot: LocalMirrorWorkspaceFence["Service"]["authorizeWorkspaceRoot"] =
    Effect.fn("LocalMirrorWorkspaceFence.authorizeWorkspaceRoot")(function* (workspaceRoot) {
      if (
        workspaceRoot.trim().length === 0 ||
        workspaceRoot.includes("\0") ||
        isNetworkPath(workspaceRoot)
      ) {
        return yield* new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot });
      }

      yield* knownWorkspaces
        .assertContains(workspaceRoot)
        .pipe(
          Effect.mapError(
            (cause) => new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot, cause }),
          ),
        );

      const realWorkspaceRoot = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(path.resolve(workspaceRoot)),
        catch: (cause) => new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot, cause }),
      });

      const rootStat = yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(realWorkspaceRoot),
        catch: (cause) =>
          new LocalMirrorFenceOperationError({
            workspaceRoot,
            relativePath: ".",
            operation: "lstat",
            cause,
          }),
      });

      if (!rootStat.isDirectory()) {
        return yield* new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot });
      }

      if (yield* serverInternalPaths.isServerInternalPath(realWorkspaceRoot)) {
        return yield* new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot });
      }

      if (
        yield* checkBlockedVcs({
          workspaceRoot,
          relativePath: ".",
          checkedPath: realWorkspaceRoot,
          includeSelfAsDirectory: true,
        })
      ) {
        return yield* new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot });
      }

      return { workspaceRoot, realWorkspaceRoot };
    });

  const resolvePath: LocalMirrorWorkspaceFence["Service"]["resolvePath"] = Effect.fn(
    "LocalMirrorWorkspaceFence.resolvePath",
  )(function* (input) {
    const { workspaceRoot, relativePath, mode } = input;
    const { realWorkspaceRoot } = yield* authorizeWorkspaceRoot(workspaceRoot);

    const lexical = validateLexicalRelativePath(relativePath);

    if (!lexical.ok) {
      return yield* new LocalMirrorPathBlockedError({
        workspaceRoot,
        relativePath,
        reason: lexical.reason,
      });
    }

    const segments = lexical.segments;
    const namedTargetPath = path.join(realWorkspaceRoot, ...segments);

    if (
      yield* checkBlockedVcs({
        workspaceRoot,
        relativePath,
        checkedPath: namedTargetPath,
        includeSelfAsDirectory: false,
        stopAtDir: realWorkspaceRoot,
      })
    ) {
      return yield* new LocalMirrorPathBlockedError({
        workspaceRoot,
        relativePath,
        reason: "vcs_metadata",
      });
    }

    const prefixPaths = segments.map((_, idx) =>
      path.join(realWorkspaceRoot, ...segments.slice(0, idx + 1)),
    );

    const prefixStats = yield* Effect.promise(() =>
      Promise.all(
        prefixPaths.map(async (prefixPath) => {
          try {
            return { ok: true as const, stat: await NodeFSP.lstat(prefixPath) };
          } catch (cause) {
            return { ok: false as const, cause };
          }
        }),
      ),
    );

    let isSymlink = false;
    let symlinkTarget: string | undefined;

    for (let depth = 1; depth <= segments.length; depth++) {
      const prefixPath = prefixPaths[depth - 1]!;
      const probe = prefixStats[depth - 1]!;
      let entryStat: NodeFS.Stats | null;

      if (probe.ok) {
        entryStat = probe.stat;
      } else {
        const code = errnoCode(probe.cause);

        if (code === "ENOENT" && mode !== "read") {
          entryStat = null;
        } else if (code === "ENOENT") {
          return yield* new LocalMirrorFileNotFoundError({ workspaceRoot, relativePath });
        } else if (code === "ENOTDIR") {
          return yield* new LocalMirrorPathBlockedError({
            workspaceRoot,
            relativePath,
            reason: "invalid_path",
          });
        } else {
          return yield* new LocalMirrorFenceOperationError({
            workspaceRoot,
            relativePath,
            operation: "lstat",
            cause: probe.cause,
          });
        }
      }

      if (entryStat === null) break;

      if (entryStat.isSymbolicLink()) {
        const rawTarget = yield* Effect.tryPromise({
          try: () => NodeFSP.readlink(prefixPath),
          catch: (cause) =>
            new LocalMirrorFenceOperationError({
              workspaceRoot,
              relativePath,
              operation: "readlink",
              cause,
            }),
        });

        // Absolute symlinks are non-portable and rejected even if they point back inside root.
        if (path.isAbsolute(rawTarget) || WINDOWS_DRIVE_PREFIX.test(rawTarget)) {
          return yield* new LocalMirrorPathBlockedError({
            workspaceRoot,
            relativePath,
            reason: "symlink_escape",
          });
        }

        const resolvedPrefix = yield* Effect.tryPromise({
          try: () => NodeFSP.realpath(prefixPath),
          catch: (cause): LocalMirrorFenceError => {
            const code = errnoCode(cause);

            if (code === "ENOENT") {
              return new LocalMirrorPathBlockedError({
                workspaceRoot,
                relativePath,
                reason: "dangling_symlink",
              });
            }

            if (code === "ELOOP") {
              return new LocalMirrorPathBlockedError({
                workspaceRoot,
                relativePath,
                reason: "symlink_escape",
              });
            }

            return new LocalMirrorFenceOperationError({
              workspaceRoot,
              relativePath,
              operation: "realpath",
              cause,
            });
          },
        });

        if (!KnownWorkspaces.isWithinRoot(path, resolvedPrefix, realWorkspaceRoot)) {
          return yield* new LocalMirrorPathBlockedError({
            workspaceRoot,
            relativePath,
            reason: "symlink_escape",
          });
        }

        if (yield* serverInternalPaths.isServerInternalPath(resolvedPrefix)) {
          return yield* new LocalMirrorPathBlockedError({
            workspaceRoot,
            relativePath,
            reason: "server_internal_path",
          });
        }

        if (
          yield* checkBlockedVcs({
            workspaceRoot,
            relativePath,
            checkedPath: resolvedPrefix,
            includeSelfAsDirectory: false,
          })
        ) {
          return yield* new LocalMirrorPathBlockedError({
            workspaceRoot,
            relativePath,
            reason: "vcs_metadata",
          });
        }

        if (depth === segments.length) {
          if (mode === "write") {
            return yield* new LocalMirrorPathBlockedError({
              workspaceRoot,
              relativePath,
              reason: "symlink_not_allowed",
            });
          }

          isSymlink = true;
          symlinkTarget = rawTarget;
        }
      }
    }

    const realPath = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));

          try {
            return path.join(await NodeFSP.realpath(candidate), ...segments.slice(depth));
          } catch (error) {
            if (errnoCode(error) !== "ENOENT") throw error;
          }
        }

        return namedTargetPath;
      },
      catch: (cause) =>
        new LocalMirrorFenceOperationError({
          workspaceRoot,
          relativePath,
          operation: "realpath",
          cause,
        }),
    });

    if (!KnownWorkspaces.isWithinRoot(path, realPath, realWorkspaceRoot)) {
      return yield* new LocalMirrorPathBlockedError({
        workspaceRoot,
        relativePath,
        reason: "symlink_escape",
      });
    }

    if (
      (yield* serverInternalPaths.isServerInternalPath(realPath)) ||
      (namedTargetPath !== realPath &&
        (yield* serverInternalPaths.isServerInternalPath(namedTargetPath)))
    ) {
      return yield* new LocalMirrorPathBlockedError({
        workspaceRoot,
        relativePath,
        reason: "server_internal_path",
      });
    }

    const relativeReal = path.relative(realWorkspaceRoot, realPath);

    if (
      (relativeReal.length > 0 && relativeReal.split(path.sep).some(isBlockedVcsSegment)) ||
      (realPath !== namedTargetPath &&
        (yield* checkBlockedVcs({
          workspaceRoot,
          relativePath,
          checkedPath: realPath,
          includeSelfAsDirectory: false,
          stopAtDir: realWorkspaceRoot,
        })))
    ) {
      return yield* new LocalMirrorPathBlockedError({
        workspaceRoot,
        relativePath,
        reason: "vcs_metadata",
      });
    }

    const result: Types.Mutable<FencedWorkspacePath> = {
      workspaceRoot,
      realWorkspaceRoot,
      relativePath,
      absolutePath: namedTargetPath,
      realPath,
      isSymlink,
    };

    if (symlinkTarget !== undefined) result.symlinkTarget = symlinkTarget;

    return result;
  });

  const openFile: LocalMirrorWorkspaceFence["Service"]["openFile"] = Effect.fn(
    "LocalMirrorWorkspaceFence.openFile",
  )(function* (input) {
    const { workspaceRoot, relativePath, mode } = input;
    const resolved = yield* resolvePath({ workspaceRoot, relativePath, mode });

    if (resolved.isSymlink) {
      return yield* new LocalMirrorPathBlockedError({
        workspaceRoot,
        relativePath,
        reason: "symlink_not_allowed",
      });
    }

    // O_NOFOLLOW blocks symlink-swap TOCTOU races; O_NONBLOCK prevents FIFO hangs.
    const flags =
      mode === "read"
        ? NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0)
        : NodeFS.constants.O_WRONLY |
          NodeFS.constants.O_CREAT |
          NodeFS.constants.O_TRUNC |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0);

    const handle = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => NodeFSP.open(resolved.realPath, flags),
        catch: (cause): LocalMirrorFenceError => {
          const code = errnoCode(cause);

          if (code === "ELOOP" || code === "EMLINK") {
            return new LocalMirrorPathBlockedError({
              workspaceRoot,
              relativePath,
              reason: "symlink_not_allowed",
            });
          }

          if (code === "ENOENT") {
            return new LocalMirrorFileNotFoundError({ workspaceRoot, relativePath });
          }

          if (code === "EISDIR") {
            return new LocalMirrorPathBlockedError({
              workspaceRoot,
              relativePath,
              reason: "not_regular_file",
            });
          }

          return new LocalMirrorFenceOperationError({
            workspaceRoot,
            relativePath,
            operation: "open",
            cause,
          });
        },
      }),
      (opened) => Effect.promise(() => opened.close()).pipe(Effect.ignore),
    );

    const stat = yield* Effect.tryPromise({
      try: () => handle.stat(),
      catch: (cause) =>
        new LocalMirrorFenceOperationError({
          workspaceRoot,
          relativePath,
          operation: "stat",
          cause,
        }),
    });

    if (!stat.isFile()) {
      return yield* new LocalMirrorPathBlockedError({
        workspaceRoot,
        relativePath,
        reason: "not_regular_file",
      });
    }

    return { path: resolved, handle, stat };
  });

  return LocalMirrorWorkspaceFence.of({
    authorizeWorkspaceRoot,
    resolvePath,
    openFile,
  });
});

export const layer = Layer.effect(LocalMirrorWorkspaceFence, make);
