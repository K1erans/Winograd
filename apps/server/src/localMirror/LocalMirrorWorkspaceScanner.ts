// oxlint-disable effecttsgo/node-builtin-import -- Shared fenced workspace walker and O_NOFOLLOW file I/O helpers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type * as C from "@t3tools/contracts/localMirror";
import * as Filter from "@t3tools/shared/localMirrorFilter";
import * as FsTr from "@t3tools/shared/localMirrorFsTranslation";
import { errnoCode } from "@t3tools/shared/localMirrorPath";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";

const IO_CHUNK = 64 * 1024;
const MAX_HOPS = 40;
const WIN_DRIVE_RE = /^[A-Za-z]:/;

export interface ScannedWorkspaceDir {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly mtimeMs: number;
}

export interface ScannedWorkspaceFile {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly executable: boolean;
}

export interface ScannedWorkspaceSymlink {
  readonly relativePath: string;
  readonly target: string;
  readonly mtimeMs: number;
}

export interface WorkspaceScanResult {
  readonly dirs: readonly ScannedWorkspaceDir[];
  readonly files: readonly ScannedWorkspaceFile[];
  readonly symlinks: readonly ScannedWorkspaceSymlink[];
  readonly skippedLargeFiles: readonly C.LocalMirrorSkippedLargeFile[];
  readonly skippedSymlinks: readonly C.LocalMirrorSkippedSymlink[];
}

export class LocalMirrorWorkspaceScanError extends Schema.TaggedError<LocalMirrorWorkspaceScanError>()(
  "LocalMirrorWorkspaceScanError",
  { cause: Schema.Defect() },
) {}

export const sha256Hex = (b: Uint8Array) => NodeCrypto.createHash("sha256").update(b).digest("hex");

export function batchByBytes<T>(
  items: readonly T[],
  maxBytes: number,
  sizeOf: (item: T) => number,
) {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;

  for (const item of items) {
    const s = sizeOf(item);

    if (cur.length && bytes + s > maxBytes) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }

    cur.push(item);
    bytes += s;
  }

  if (cur.length) out.push(cur);

  return out;
}

export async function readHandleAllBytes(h: NodeFSP.FileHandle, size: number): Promise<Uint8Array> {
  if (!size) return new Uint8Array(0);
  const buf = Buffer.allocUnsafe(size);
  let off = 0;

  while (off < size) {
    const { bytesRead } = await h.read(buf, off, size - off, off);

    if (!bytesRead) break;
    off += bytesRead;
  }

  return new Uint8Array(buf.buffer, buf.byteOffset, off);
}

export async function hashFileHandle(h: NodeFSP.FileHandle): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  const buf = Buffer.allocUnsafe(IO_CHUNK);

  for (let pos = 0; ;) {
    const { bytesRead } = await h.read(buf, 0, buf.length, pos);

    if (!bytesRead) break;
    hash.update(buf.subarray(0, bytesRead));
    pos += bytesRead;
  }

  return hash.digest("hex");
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  conc: number,
  fn: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  if (!items.length) return [];
  const out = new Array<R>(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(conc, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]!);
      }
    }),
  );

  return out;
}

export async function withRegularFileNoFollow<R>(
  absPath: string,
  maxBytes: number,
  onOk: (h: NodeFSP.FileHandle, st: NodeFS.Stats) => Promise<R>,
) {
  let h: NodeFSP.FileHandle;

  try {
    h = await NodeFSP.open(absPath, Fence.NOFOLLOW_READ_FLAGS);
  } catch (e) {
    const c = errnoCode(e);

    if (c === "ENOENT" || c === "ELOOP" || c === "EMLINK" || c === "EISDIR")
      return { kind: "skip" as const };
    throw e;
  }

  try {
    const st = await h.stat();

    if (!st.isFile()) return { kind: "skip" as const };

    return st.size > maxBytes
      ? ({ kind: "too-large", sizeBytes: st.size, mtimeMs: st.mtimeMs } as const)
      : ({
          kind: "ok",
          value: await onOk(h, st),
          executable: FsTr.hasExecutableBit(st.mode),
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
        } as const);
  } finally {
    await h.close().catch(() => undefined);
  }
}

export const readRegularFileNoFollow = (absPath: string, maxBytes: number) =>
  withRegularFileNoFollow(absPath, maxBytes, (h, st) => readHandleAllBytes(h, st.size)).then((r) =>
    r.kind === "ok"
      ? ({ kind: "ok", bytes: r.value, executable: r.executable, mtimeMs: r.mtimeMs } as const)
      : r,
  );

type FencedReadResult =
  | { readonly kind: "ok"; readonly bytes: Uint8Array; readonly executable: boolean }
  | { readonly kind: "too-large"; readonly sizeBytes: number; readonly mtimeMs: number }
  | { readonly kind: "not-found" }
  | { readonly kind: "blocked"; readonly reason: Fence.LocalMirrorPathBlockedReason }
  | { readonly kind: "skip" };

export const readFencedFileBounded = <E>(
  fence: Fence.LocalMirrorWorkspaceFence["Service"],
  w: string,
  rel: string,
  limit: number,
  mapReadErr: (cause: unknown) => E,
): Effect.Effect<FencedReadResult, E> =>
  Effect.scoped(
    Effect.gen(function* () {
      const opened = yield* fence
        .openFile({ workspaceRoot: w, relativePath: rel, mode: "read" })
        .pipe(
          Effect.map((o) => ({ kind: "opened" as const, o })),
          Effect.catchTags({
            LocalMirrorFileNotFoundError: () => Effect.succeed({ kind: "not-found" as const }),
            LocalMirrorPathBlockedError: (err) =>
              Effect.succeed({ kind: "blocked" as const, reason: err.reason }),
            LocalMirrorWorkspaceUnauthorizedError: () => Effect.succeed({ kind: "skip" as const }),
            LocalMirrorFenceOperationError: () => Effect.succeed({ kind: "skip" as const }),
          }),
        );

      if (opened.kind !== "opened") return opened;
      const { o } = opened;

      return yield* Effect.tryPromise({
        try: async (): Promise<FencedReadResult> =>
          o.stat.size > limit
            ? { kind: "too-large", sizeBytes: o.stat.size, mtimeMs: o.stat.mtimeMs }
            : {
                kind: "ok",
                bytes: await readHandleAllBytes(o.handle, o.stat.size),
                executable: FsTr.hasExecutableBit(o.stat.mode),
              },
        catch: mapReadErr,
      });
    }),
  );

/** Walks `rawTarget` segment-by-segment following intermediate symlinks so chained symlinks cannot escape. */
export async function validateSymlinkTargetOnDisk(
  path: Path.Path,
  realRoot: string,
  parentReal: string,
  rawTarget: string,
  isInternal: (abs: string) => Promise<boolean>,
): Promise<"ok" | "escapes_root" | "vcs_metadata" | "server_internal_path"> {
  if (
    path.isAbsolute(rawTarget) ||
    WIN_DRIVE_RE.test(rawTarget) ||
    !KnownWorkspaces.isWithinRoot(path, parentReal, realRoot)
  )
    return "escapes_root";
  const q = rawTarget.replace(/\\/g, "/").split("/");
  let cur = parentReal;
  let hops = 0;

  while (q.length) {
    const seg = q.shift()!;

    if (!seg || seg === ".") continue;

    if (seg === "..") {
      if (cur === realRoot) return "escapes_root";
      cur = path.dirname(cur);

      if (!KnownWorkspaces.isWithinRoot(path, cur, realRoot)) return "escapes_root";
      continue;
    }

    if (Fence.isBlockedVcsSegment(seg)) return "vcs_metadata";
    const next = path.join(cur, seg);

    if (!KnownWorkspaces.isWithinRoot(path, next, realRoot)) return "escapes_root";
    let st: NodeFS.Stats | null = null;

    try {
      st = await NodeFSP.lstat(next);
    } catch (e) {
      const c = errnoCode(e);

      if (c !== "ENOENT" && c !== "ENOTDIR") return "escapes_root";
    }

    if (st?.isSymbolicLink()) {
      if (++hops > MAX_HOPS) return "escapes_root";
      const nested = await NodeFSP.readlink(next).catch(() => null);

      if (!nested || path.isAbsolute(nested) || WIN_DRIVE_RE.test(nested)) return "escapes_root";
      q.unshift(...nested.replace(/\\/g, "/").split("/"));
      continue;
    }

    if (await isInternal(next)) return "server_internal_path";
    cur = next;
  }

  if (!KnownWorkspaces.isWithinRoot(path, cur, realRoot)) return "escapes_root";

  if (await isInternal(cur)) return "server_internal_path";

  return path.relative(realRoot, cur).split(path.sep).some(Fence.isBlockedVcsSegment)
    ? "vcs_metadata"
    : "ok";
}

export const scanFencedWorkspace = Effect.fnUntraced(function* (input: {
  readonly path: Path.Path;
  readonly fence: Fence.LocalMirrorWorkspaceFence["Service"];
  readonly realWorkspaceRoot: string;
  readonly filter: C.LocalMirrorFilterOverrides;
  readonly maxBulkFileBytes?: number;
  readonly startDir?: string;
  readonly startRel?: string;
  readonly includeFiles?: boolean;
  readonly includeSymlinks?: boolean;
}) {
  const { path, fence, realWorkspaceRoot: root, filter } = input;
  const incFiles = input.includeFiles !== false;
  const incLinks = input.includeSymlinks !== false;
  const limit = input.maxBulkFileBytes ?? Number.MAX_SAFE_INTEGER;
  const startDir = input.startDir ?? root;
  const startRel = input.startRel ?? "";
  const runP = Effect.runPromiseWith(yield* Effect.context<never>());
  const isInternal = (abs: string) => runP(fence.isServerInternalPath(abs));
  const isBareGit = (abs: string) => runP(fence.isBareGitDirectory(abs));

  return yield* Effect.tryPromise({
    try: async (): Promise<WorkspaceScanResult> => {
      const dirs: ScannedWorkspaceDir[] = [];
      const files: ScannedWorkspaceFile[] = [];
      const symlinks: ScannedWorkspaceSymlink[] = [];
      const skippedLargeFiles: C.LocalMirrorSkippedLargeFile[] = [];
      const skippedSymlinks: C.LocalMirrorSkippedSymlink[] = [];
      const seen = new Set<string>();
      const out = { dirs, files, symlinks, skippedLargeFiles, skippedSymlinks };

      if ((await isInternal(startDir)) || (startDir !== root && (await isBareGit(startDir))))
        return out;
      const stack = [[startDir, startRel] as const];

      while (stack.length) {
        const [absDir, relDir] = stack.pop()!;
        let dirents: NodeFS.Dirent[];

        try {
          dirents = await NodeFSP.readdir(absDir, { withFileTypes: true });
        } catch (e) {
          const c = errnoCode(e);

          if (c === "ENOENT" || c === "EACCES" || c === "ENOTDIR") continue;
          throw e;
        }

        dirents.sort((a, b) => a.name.localeCompare(b.name));
        const pending: Array<readonly [string, string]> = [];

        for (const d of dirents) {
          const canon = FsTr.canonicalizeLocalMirrorPath(d.name);
          const rel = relDir ? `${relDir}/${canon}` : canon;

          if (seen.has(rel)) continue;
          const abs = path.join(absDir, d.name);

          if (d.isSymbolicLink()) {
            if (
              !incLinks ||
              Filter.isExcludedLocalMirrorPath(rel, filter) ||
              (await isInternal(abs))
            )
              continue;

            const pair = await Promise.all([NodeFSP.readlink(abs), NodeFSP.lstat(abs)]).catch(
              () => null,
            );

            if (!pair?.[1].isSymbolicLink()) continue;
            seen.add(rel);

            const v = FsTr.validatePortableSymlinkTarget({
              linkRelativePath: rel,
              rawTarget: pair[0],
            });

            if (!v.ok) {
              skippedSymlinks.push({ relativePath: rel, reason: v.reason });
              continue;
            }

            const parentReal = await NodeFSP.realpath(absDir).catch(() => absDir);

            const disk = await validateSymlinkTargetOnDisk(
              path,
              root,
              parentReal,
              v.portableTarget,
              isInternal,
            );

            if (disk !== "ok")
              skippedSymlinks.push({
                relativePath: rel,
                reason: disk === "vcs_metadata" ? "vcs_metadata" : "escapes_root",
              });
            else
              symlinks.push({
                relativePath: rel,
                target: v.portableTarget,
                mtimeMs: pair[1].mtimeMs,
              });
          } else if (d.isDirectory()) {
            if (Filter.isExcludedLocalMirrorDirectory(rel, filter) || (await isInternal(abs)))
              continue;
            const st = await NodeFSP.lstat(abs).catch(() => null);

            if (!st?.isDirectory() || st.isSymbolicLink() || (await isBareGit(abs))) continue;
            seen.add(rel);
            dirs.push({ relativePath: rel, absolutePath: abs, mtimeMs: st.mtimeMs });
            stack.push([abs, rel]);
          } else if (incFiles && d.isFile() && !Filter.isExcludedLocalMirrorPath(rel, filter)) {
            if (d.name.includes(".sqlite") && (await isInternal(abs))) continue;
            seen.add(rel);
            pending.push([rel, abs]);
          }
        }

        for (let i = 0; i < pending.length; i++) {
          const [rel, abs] = pending[i]!;
          let st: NodeFS.Stats | null = null;

          try {
            st = NodeFS.lstatSync(abs);
          } catch {}

          if (st?.isFile() && !st.isSymbolicLink()) {
            if (st.size > limit)
              skippedLargeFiles.push({
                relativePath: rel,
                sizeBytes: st.size,
                mtimeMs: st.mtimeMs,
              });
            else
              files.push({
                relativePath: rel,
                absolutePath: abs,
                sizeBytes: st.size,
                mtimeMs: st.mtimeMs,
                executable: FsTr.hasExecutableBit(st.mode),
              });
          }

          if ((i & 255) === 255) await new Promise<void>((r) => setImmediate(r));
        }
      }

      const cmp = (a: { readonly relativePath: string }, b: { readonly relativePath: string }) =>
        a.relativePath.localeCompare(b.relativePath);

      for (const arr of [dirs, files, symlinks, skippedLargeFiles, skippedSymlinks]) arr.sort(cmp);

      return { dirs, files, symlinks, skippedLargeFiles, skippedSymlinks };
    },
    catch: (cause) => new LocalMirrorWorkspaceScanError({ cause }),
  });
});
