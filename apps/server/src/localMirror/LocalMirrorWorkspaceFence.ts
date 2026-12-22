// oxlint-disable effecttsgo/node-builtin-import -- Needs O_NOFOLLOW/O_NONBLOCK open flags, lstat, readlink, and case-preserving realpath.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import { errnoCode, isBlockedLocalMirrorVcsSegment } from "@t3tools/shared/localMirrorPath";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as S from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";

const WIN_DRIVE_RE = /^[A-Za-z]:/;
const BARE_PROBES = "HEAD config commondir objects refs hooks .git".split(" ");
const NOFOLLOW = (NodeFS.constants.O_NOFOLLOW ?? 0) | (NodeFS.constants.O_NONBLOCK ?? 0);
export const NOFOLLOW_READ_FLAGS = NodeFS.constants.O_RDONLY | NOFOLLOW;
const Str = S.String;

export { isBlockedLocalMirrorVcsSegment as isBlockedVcsSegment };

export const LocalMirrorPathBlockedReason = S.Literals([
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

export class LocalMirrorWorkspaceUnauthorizedError extends S.TaggedError<LocalMirrorWorkspaceUnauthorizedError>()(
  "LocalMirrorWorkspaceUnauthorizedError",
  { workspaceRoot: Str, cause: S.optional(S.Defect()) },
) {
  override get message() {
    return `Workspace root '${this.workspaceRoot}' is not authorized for Local Mirror access.`;
  }
}

export class LocalMirrorPathBlockedError extends S.TaggedError<LocalMirrorPathBlockedError>()(
  "LocalMirrorPathBlockedError",
  { workspaceRoot: Str, relativePath: Str, reason: LocalMirrorPathBlockedReason },
) {
  override get message() {
    return `Local Mirror blocked path '${this.relativePath}' in '${this.workspaceRoot}' (${this.reason}).`;
  }
}

export class LocalMirrorFileNotFoundError extends S.TaggedError<LocalMirrorFileNotFoundError>()(
  "LocalMirrorFileNotFoundError",
  { workspaceRoot: Str, relativePath: Str },
) {
  override get message() {
    return `Local Mirror path '${this.relativePath}' does not exist in '${this.workspaceRoot}'.`;
  }
}

export class LocalMirrorFenceOperationError extends S.TaggedError<LocalMirrorFenceOperationError>()(
  "LocalMirrorFenceOperationError",
  {
    workspaceRoot: Str,
    relativePath: Str,
    operation: S.Literals(["realpath", "lstat", "readlink", "open", "stat", "close"]),
    cause: S.Defect(),
  },
) {
  override get message() {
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
    readonly isServerInternalPath: (absolutePath: string) => Effect.Effect<boolean>;
    readonly isBareGitDirectory: (absoluteDir: string) => Effect.Effect<boolean>;
  }
>()("wino/localMirror/LocalMirrorWorkspaceFence") {}

type Svc = LocalMirrorWorkspaceFence["Service"];

const blocked = (w: string, r: string, reason: LocalMirrorPathBlockedReason) =>
  new LocalMirrorPathBlockedError({ workspaceRoot: w, relativePath: r, reason });

const notFound = (w: string, r: string) =>
  new LocalMirrorFileNotFoundError({ workspaceRoot: w, relativePath: r });

const opErr =
  (w: string, r: string, op: LocalMirrorFenceOperationError["operation"]) => (cause: unknown) =>
    new LocalMirrorFenceOperationError({ workspaceRoot: w, relativePath: r, operation: op, cause });

const tryOp = <A>(
  w: string,
  r: string,
  op: LocalMirrorFenceOperationError["operation"],
  fn: () => Promise<A>,
) => Effect.tryPromise({ try: fn, catch: opErr(w, r, op) });

export const mapOpenNoFollowCode = (w: string, r: string, code: string | undefined) =>
  code === "ELOOP" || code === "EMLINK"
    ? blocked(w, r, "symlink_not_allowed")
    : code === "ENOENT"
      ? notFound(w, r)
      : code === "EISDIR"
        ? blocked(w, r, "not_regular_file")
        : null;

function validateLexical(rel: string) {
  const bad = (reason: "invalid_path" | "path_traversal" | "vcs_metadata") => ({
    ok: false as const,
    reason,
  });

  if (!rel || rel.includes("\0")) return bad("invalid_path");

  if (/^[/\\]/.test(rel) || WIN_DRIVE_RE.test(rel) || isNetworkPath(rel))
    return bad("path_traversal");

  for (const s of rel.split(/[\\/]/)) {
    if (s === "..") return bad("path_traversal");

    if (s && isBlockedLocalMirrorVcsSegment(s)) return bad("vcs_metadata");
  }

  if (rel.includes("\\")) return bad("invalid_path");
  const segments = rel.split("/");

  return segments.some((s) => !s || s === ".")
    ? bad("invalid_path")
    : { ok: true as const, segments };
}

type BareProbe = readonly (NodeFS.Stats | null)[];

const probeBareDir = (path: Path.Path, dir: string): Promise<BareProbe> =>
  Promise.all(
    BARE_PROBES.map((n) =>
      NodeFSP.lstat(path.join(dir, n)).catch((e: NodeJS.ErrnoException) =>
        e.code === "ENOENT" || e.code === "ENOTDIR" ? null : Promise.reject(e),
      ),
    ),
  );

// BARE_PROBES order: 0:HEAD, 1:config, 2:commondir, 3:objects, 4:refs, 5:hooks, 6:.git
const isBareProbe = (p: BareProbe) => Boolean(p[0] && (p[2] || (p[3] && p[4])));

const wouldCreateBareRepo = (p: BareProbe, child: string | undefined) => {
  if (!child) return false;
  const lo = child.toLowerCase();

  return (
    ((lo === "head" || lo === "config" || lo === "commondir") &&
      Boolean(p[3] || p[4] || p[2] || p[5])) ||
    ((lo === "objects" || lo === "refs" || lo === "hooks" || lo === "commondir") &&
      Boolean(p[0] || p[1])) ||
    (lo === "head" && Boolean(p[1])) ||
    (lo === "config" && Boolean(p[0]))
  );
};

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const known = yield* KnownWorkspaces.KnownWorkspaces;
  const internal = yield* ServerInternalPaths.ServerInternalPaths;

  const isInBlockedVcs = async (
    abs: string,
    selfDir: boolean,
    stopAt?: string,
    isWrite = false,
  ) => {
    if (abs.split(path.sep).some((s) => s.length > 0 && isBlockedLocalMirrorVcsSegment(s)))
      return true;
    let folder = selfDir ? abs : path.dirname(abs);
    let child = selfDir ? undefined : path.basename(abs);

    const hit = (p: BareProbe, dir: string, ch: string | undefined) =>
      isBareProbe(p) || (isWrite && wouldCreateBareRepo(p, ch))
        ? true
        : dir !== stopAt && (p[6]?.isFile() || p[6]?.isDirectory())
          ? false
          : null;

    if (stopAt !== undefined) {
      const chain: Array<readonly [string, string | undefined]> = [];

      for (;;) {
        chain.push([folder, child]);
        const parent = folder === stopAt ? folder : path.dirname(folder);

        if (parent === folder) break;
        [child, folder] = [path.basename(folder), parent];
      }

      const probes = await Promise.all(chain.map(([d]) => probeBareDir(path, d)));

      return (
        chain.reduce<boolean | null>((acc, [d, c], i) => acc ?? hit(probes[i]!, d, c), null) ??
        false
      );
    }

    for (;;) {
      const res = hit(await probeBareDir(path, folder), folder, child);

      if (res !== null) return res;
      const parent = path.dirname(folder);

      if (parent === folder) return false;
      [child, folder] = [path.basename(folder), parent];
    }
  };

  const checkVcs = (
    w: string,
    r: string,
    abs: string,
    selfDir: boolean,
    stopAt?: string,
    isWrite = false,
  ) => tryOp(w, r, "lstat", () => isInBlockedVcs(abs, selfDir, stopAt, isWrite));

  const isBareGitDirectory = (dir: string) =>
    Effect.promise(() => probeBareDir(path, dir).then(isBareProbe, () => false));

  const authorizeWorkspaceRoot: Svc["authorizeWorkspaceRoot"] = Effect.fn(
    "LocalMirrorWorkspaceFence.authorizeWorkspaceRoot",
  )(function* (w) {
    if (!w.trim() || w.includes("\0") || isNetworkPath(w))
      return yield* new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot: w });
    yield* known
      .assertContains(w)
      .pipe(
        Effect.mapError(
          (cause) => new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot: w, cause }),
        ),
      );

    const realRoot = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(path.resolve(w)),
      catch: (cause) => new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot: w, cause }),
    });

    const st = yield* tryOp(w, ".", "lstat", () => NodeFSP.lstat(realRoot));

    if (
      !st.isDirectory() ||
      (yield* internal.isServerInternalPath(realRoot)) ||
      (yield* checkVcs(w, ".", realRoot, true))
    )
      return yield* new LocalMirrorWorkspaceUnauthorizedError({ workspaceRoot: w });

    return { workspaceRoot: w, realWorkspaceRoot: realRoot };
  });

  const resolvePath: Svc["resolvePath"] = Effect.fn("LocalMirrorWorkspaceFence.resolvePath")(
    function* ({ workspaceRoot: w, relativePath: r, mode }) {
      const { realWorkspaceRoot: root } = yield* authorizeWorkspaceRoot(w);
      const lex = validateLexical(r);

      if (!lex.ok) return yield* blocked(w, r, lex.reason);
      const segs = lex.segments;
      const namedAbs = path.join(root, ...segs);
      const isWrite = mode === "write";

      if (yield* checkVcs(w, r, namedAbs, false, root, isWrite))
        return yield* blocked(w, r, "vcs_metadata");
      const prefixes = segs.map((_, i) => path.join(root, ...segs.slice(0, i + 1)));

      const probes = yield* Effect.forEach(
        prefixes,
        (p) =>
          Effect.promise(() =>
            NodeFSP.lstat(p).then(
              (stat) => ({ ok: true as const, stat }),
              (cause) => ({ ok: false as const, cause }),
            ),
          ),
        { concurrency: "unbounded" },
      );

      let isSymlink = false;
      let symlinkTarget: string | undefined;

      for (let i = 0; i < segs.length; i++) {
        const probe = probes[i]!;

        if (!probe.ok) {
          const c = errnoCode(probe.cause);

          if (c === "ENOENT" && mode !== "read") break;

          if (c === "ENOENT") return yield* notFound(w, r);

          if (c === "ENOTDIR") return yield* blocked(w, r, "invalid_path");

          return yield* opErr(w, r, "lstat")(probe.cause);
        }

        if (!probe.stat.isSymbolicLink()) continue;
        const rawTarget = yield* tryOp(w, r, "readlink", () => NodeFSP.readlink(prefixes[i]!));

        if (path.isAbsolute(rawTarget) || WIN_DRIVE_RE.test(rawTarget))
          return yield* blocked(w, r, "symlink_escape");

        const resPref = yield* Effect.tryPromise({
          try: () => NodeFSP.realpath(prefixes[i]!),
          catch: (c): LocalMirrorFenceError => {
            const code = errnoCode(c);

            if (code === "ENOENT") return blocked(w, r, "dangling_symlink");

            return code === "ELOOP" ? blocked(w, r, "symlink_escape") : opErr(w, r, "realpath")(c);
          },
        });

        if (!KnownWorkspaces.isWithinRoot(path, resPref, root))
          return yield* blocked(w, r, "symlink_escape");

        if (yield* internal.isServerInternalPath(resPref))
          return yield* blocked(w, r, "server_internal_path");

        if (yield* checkVcs(w, r, resPref, false, undefined, isWrite))
          return yield* blocked(w, r, "vcs_metadata");

        if (i === segs.length - 1) {
          if (isWrite) return yield* blocked(w, r, "symlink_not_allowed");
          isSymlink = true;
          symlinkTarget = rawTarget;
        }
      }

      const realPath = yield* tryOp(w, r, "realpath", async () => {
        for (let d = segs.length; d > 0; d--) {
          try {
            return path.join(
              await NodeFSP.realpath(path.join(root, ...segs.slice(0, d))),
              ...segs.slice(d),
            );
          } catch (e) {
            if (errnoCode(e) !== "ENOENT") throw e;
          }
        }

        return namedAbs;
      });

      if (!KnownWorkspaces.isWithinRoot(path, realPath, root))
        return yield* blocked(w, r, "symlink_escape");

      if (
        (yield* internal.isServerInternalPath(realPath)) ||
        (namedAbs !== realPath && (yield* internal.isServerInternalPath(namedAbs)))
      )
        return yield* blocked(w, r, "server_internal_path");
      const relReal = path.relative(root, realPath);

      if (
        (relReal && relReal.split(path.sep).some(isBlockedLocalMirrorVcsSegment)) ||
        (realPath !== namedAbs && (yield* checkVcs(w, r, realPath, false, root, isWrite)))
      )
        return yield* blocked(w, r, "vcs_metadata");

      return {
        workspaceRoot: w,
        realWorkspaceRoot: root,
        relativePath: r,
        absolutePath: namedAbs,
        realPath,
        isSymlink,
        ...(symlinkTarget !== undefined && { symlinkTarget }),
      };
    },
  );

  const openFile: Svc["openFile"] = Effect.fn("LocalMirrorWorkspaceFence.openFile")(function* ({
    workspaceRoot: w,
    relativePath: r,
    mode,
  }) {
    const resolved = yield* resolvePath({ workspaceRoot: w, relativePath: r, mode });

    if (resolved.isSymlink) return yield* blocked(w, r, "symlink_not_allowed");

    const flags =
      mode === "read"
        ? NOFOLLOW_READ_FLAGS
        : NodeFS.constants.O_WRONLY |
          NodeFS.constants.O_CREAT |
          NodeFS.constants.O_TRUNC |
          NOFOLLOW;

    const handle = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => NodeFSP.open(resolved.realPath, flags),
        catch: (c): LocalMirrorFenceError =>
          mapOpenNoFollowCode(w, r, errnoCode(c)) ?? opErr(w, r, "open")(c),
      }),
      (h) => Effect.promise(() => h.close()).pipe(Effect.ignore),
    );

    const stat = yield* tryOp(w, r, "stat", () => handle.stat());

    if (!stat.isFile()) return yield* blocked(w, r, "not_regular_file");

    return { path: resolved, handle, stat };
  });

  return LocalMirrorWorkspaceFence.of({
    authorizeWorkspaceRoot,
    resolvePath,
    openFile,
    isServerInternalPath: internal.isServerInternalPath,
    isBareGitDirectory,
  });
});

export const layer = Layer.effect(LocalMirrorWorkspaceFence, make);
