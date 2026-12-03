// @effect-diagnostics nodeBuiltinImport:off -- Needs O_NOFOLLOW/O_NONBLOCK open flags, lstat, readlink, and case-preserving realpath.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import { errnoCode } from "@t3tools/shared/localMirrorPath";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerInternalPaths from "../auth/serverInternalPaths.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";

const WIN_DRIVE_RE = /^[A-Za-z]:/;
const WIN_GIT_RE = /^GIT~\d+$/;
const BARE_PROBES = ["HEAD", "config", "commondir", "objects", "refs", "hooks", ".git"] as const;

export function isBlockedVcsSegment(segment: string): boolean {
  for (const c of [segment, segment.normalize("NFC")]) {
    const base = (c.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();

    if (base === ".GIT" || base === ".HG" || base === ".SVN" || WIN_GIT_RE.test(base)) return true;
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
  { workspaceRoot: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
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
  override get message() {
    return `Local Mirror blocked path '${this.relativePath}' in '${this.workspaceRoot}' (${this.reason}).`;
  }
}

export class LocalMirrorFileNotFoundError extends Schema.TaggedError<LocalMirrorFileNotFoundError>()(
  "LocalMirrorFileNotFoundError",
  { workspaceRoot: Schema.String, relativePath: Schema.String },
) {
  override get message() {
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

const blocked = (w: string, r: string, reason: LocalMirrorPathBlockedReason) =>
  new LocalMirrorPathBlockedError({ workspaceRoot: w, relativePath: r, reason });

const opErr =
  (w: string, r: string, operation: LocalMirrorFenceOperationError["operation"]) =>
  (cause: unknown) =>
    new LocalMirrorFenceOperationError({ workspaceRoot: w, relativePath: r, operation, cause });

const tryOp = <A>(
  w: string,
  r: string,
  op: LocalMirrorFenceOperationError["operation"],
  fn: () => Promise<A>,
) => Effect.tryPromise({ try: fn, catch: opErr(w, r, op) });

function validateLexical(rel: string) {
  if (!rel || rel.includes("\0")) return { ok: false as const, reason: "invalid_path" as const };

  if (rel.startsWith("/") || rel.startsWith("\\") || WIN_DRIVE_RE.test(rel) || isNetworkPath(rel))
    return { ok: false as const, reason: "path_traversal" as const };

  for (const s of rel.split(/[\\/]/)) {
    if (s === "..") return { ok: false as const, reason: "path_traversal" as const };

    if (s && isBlockedVcsSegment(s)) return { ok: false as const, reason: "vcs_metadata" as const };
  }

  if (rel.includes("\\")) return { ok: false as const, reason: "invalid_path" as const };
  const segments = rel.split("/");

  return segments.some((s) => !s || s === ".")
    ? { ok: false as const, reason: "invalid_path" as const }
    : { ok: true as const, segments };
}

async function probeBareDir(path: Path.Path, dir: string) {
  const [head, config, commondir, objects, refs, hooks, dotGit] = await Promise.all(
    BARE_PROBES.map((n) =>
      NodeFSP.lstat(path.join(dir, n)).catch((e: NodeJS.ErrnoException) =>
        e.code === "ENOENT" || e.code === "ENOTDIR" ? null : Promise.reject(e),
      ),
    ),
  );

  return { head, config, commondir, objects, refs, hooks, dotGit };
}

const isBareProbe = (p: Awaited<ReturnType<typeof probeBareDir>>) =>
  Boolean(p.head && (p.commondir || (p.objects && p.refs)));

function wouldCreateBareRepo(
  p: Awaited<ReturnType<typeof probeBareDir>>,
  child: string | undefined,
) {
  if (!child) return false;
  const lo = child.toLowerCase();

  if (
    (lo === "head" || lo === "config" || lo === "commondir") &&
    Boolean(p.objects || p.refs || p.commondir || p.hooks)
  )
    return true;

  if (
    (lo === "objects" || lo === "refs" || lo === "hooks" || lo === "commondir") &&
    Boolean(p.head || p.config)
  )
    return true;

  return (lo === "head" && Boolean(p.config)) || (lo === "config" && Boolean(p.head));
}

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
    if (abs.split(path.sep).some((s) => s.length > 0 && isBlockedVcsSegment(s))) return true;
    let folder = selfDir ? abs : path.dirname(abs);
    let child = selfDir ? undefined : path.basename(abs);

    if (stopAt !== undefined) {
      const chain: Array<{ readonly dir: string; readonly ch: string | undefined }> = [];

      while (true) {
        chain.push({ dir: folder, ch: child });

        if (folder === stopAt) break;
        const parent = path.dirname(folder);

        if (parent === folder) break;
        child = path.basename(folder);
        folder = parent;
      }

      const probes = await Promise.all(chain.map((x) => probeBareDir(path, x.dir)));

      for (let i = 0; i < chain.length; i++) {
        const p = probes[i]!;

        if (isBareProbe(p) || (isWrite && wouldCreateBareRepo(p, chain[i]!.ch))) return true;

        if (chain[i]!.dir !== stopAt && (p.dotGit?.isFile() || p.dotGit?.isDirectory()))
          return false;
      }

      return false;
    }

    while (true) {
      const p = await probeBareDir(path, folder);

      if (isBareProbe(p) || (isWrite && wouldCreateBareRepo(p, child))) return true;

      if (folder !== stopAt && (p.dotGit?.isFile() || p.dotGit?.isDirectory())) return false;

      if (stopAt !== undefined && folder === stopAt) break;
      const parent = path.dirname(folder);

      if (parent === folder) break;
      child = path.basename(folder);
      folder = parent;
    }

    return false;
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
    Effect.promise(() =>
      probeBareDir(path, dir)
        .then(isBareProbe)
        .catch(() => false),
    );

  const authorizeWorkspaceRoot: LocalMirrorWorkspaceFence["Service"]["authorizeWorkspaceRoot"] =
    Effect.fn("LocalMirrorWorkspaceFence.authorizeWorkspaceRoot")(function* (w) {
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

  const resolvePath: LocalMirrorWorkspaceFence["Service"]["resolvePath"] = Effect.fn(
    "LocalMirrorWorkspaceFence.resolvePath",
  )(function* ({ workspaceRoot: w, relativePath: r, mode }) {
    const { realWorkspaceRoot: root } = yield* authorizeWorkspaceRoot(w);
    const lex = validateLexical(r);

    if (!lex.ok) return yield* blocked(w, r, lex.reason);
    const segs = lex.segments;
    const namedAbs = path.join(root, ...segs);
    const isWrite = mode === "write";

    if (yield* checkVcs(w, r, namedAbs, false, root, isWrite))
      return yield* blocked(w, r, "vcs_metadata");

    const prefixes = segs.map((_, i) => path.join(root, ...segs.slice(0, i + 1)));

    const probes = yield* Effect.promise(() =>
      Promise.all(
        prefixes.map((p) =>
          NodeFSP.lstat(p).then(
            (stat) => ({ ok: true as const, stat }),
            (cause) => ({ ok: false as const, cause }),
          ),
        ),
      ),
    );

    let isSymlink = false;
    let symlinkTarget: string | undefined;

    for (let i = 0; i < segs.length; i++) {
      const probe = probes[i]!;
      let st: NodeFS.Stats | null;

      if (probe.ok) st = probe.stat;
      else {
        const c = errnoCode(probe.cause);

        if (c === "ENOENT" && mode !== "read") st = null;
        else if (c === "ENOENT")
          return yield* new LocalMirrorFileNotFoundError({ workspaceRoot: w, relativePath: r });
        else if (c === "ENOTDIR") return yield* blocked(w, r, "invalid_path");
        else return yield* opErr(w, r, "lstat")(probe.cause);
      }

      if (!st) break;

      if (!st.isSymbolicLink()) continue;

      const rawTarget = yield* tryOp(w, r, "readlink", () => NodeFSP.readlink(prefixes[i]!));

      if (path.isAbsolute(rawTarget) || WIN_DRIVE_RE.test(rawTarget))
        return yield* blocked(w, r, "symlink_escape");

      const resPref = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(prefixes[i]!),
        catch: (c): LocalMirrorFenceError => {
          const code = errnoCode(c);

          if (code === "ENOENT") return blocked(w, r, "dangling_symlink");

          if (code === "ELOOP") return blocked(w, r, "symlink_escape");

          return opErr(w, r, "realpath")(c);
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
      (relReal && relReal.split(path.sep).some(isBlockedVcsSegment)) ||
      (realPath !== namedAbs && (yield* checkVcs(w, r, realPath, false, root, isWrite)))
    )
      return yield* blocked(w, r, "vcs_metadata");

    const base = {
      workspaceRoot: w,
      realWorkspaceRoot: root,
      relativePath: r,
      absolutePath: namedAbs,
      realPath,
      isSymlink,
    };

    return symlinkTarget !== undefined ? { ...base, symlinkTarget } : base;
  });

  const openFile: LocalMirrorWorkspaceFence["Service"]["openFile"] = Effect.fn(
    "LocalMirrorWorkspaceFence.openFile",
  )(function* ({ workspaceRoot: w, relativePath: r, mode }) {
    const resolved = yield* resolvePath({ workspaceRoot: w, relativePath: r, mode });

    if (resolved.isSymlink) return yield* blocked(w, r, "symlink_not_allowed");
    const nf = (NodeFS.constants.O_NOFOLLOW ?? 0) | (NodeFS.constants.O_NONBLOCK ?? 0);

    const flags =
      mode === "read"
        ? NodeFS.constants.O_RDONLY | nf
        : NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_TRUNC | nf;

    const handle = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => NodeFSP.open(resolved.realPath, flags),
        catch: (c): LocalMirrorFenceError => {
          const code = errnoCode(c);

          return code === "ELOOP" || code === "EMLINK"
            ? blocked(w, r, "symlink_not_allowed")
            : code === "ENOENT"
              ? new LocalMirrorFileNotFoundError({ workspaceRoot: w, relativePath: r })
              : code === "EISDIR"
                ? blocked(w, r, "not_regular_file")
                : opErr(w, r, "open")(c);
        },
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
