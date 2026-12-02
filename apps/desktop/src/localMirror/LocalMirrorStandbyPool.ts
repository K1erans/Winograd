// @effect-diagnostics globalTimers:off globalDate:off nodeBuiltinImport:off -- Desktop Standby CoW Worktree Pool running inside Electron UtilityProcess.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  LocalMirrorWorktreeDeltaMetaSchema,
  type LocalMirrorSkippedLargeFile,
  type LocalMirrorWorktreeDeltaBaseEntry,
  type LocalMirrorWorktreeDeltaMeta,
  type LocalMirrorWorktreeDeltaRequest,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  createWorktreeDeltaFrameDecoder,
  decodeWorktreeDeltaFramePayload,
  decodeWorktreeDeltaRecords,
  decompressZstd,
  decompressZstdWithDictionary,
  LOCAL_MIRROR_DELTA_OP,
  LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND,
  type LocalMirrorWorktreeDeltaRecord,
} from "@t3tools/shared/localMirrorDictDelta";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
} from "@t3tools/shared/localMirrorFilter";
import { errnoCode, toReadableSlug } from "@t3tools/shared/localMirrorPath";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import { resolveWorkspaceMirrorChildPath } from "./LocalMirrorCacheLayout.ts";

const DEFAULT_MAX_STANDBY_PROJECTS = 2;
const DEFAULT_MAX_NON_COW_STANDBY_BYTES = 512 * 1024 * 1024;
const CLONE_CONCURRENCY = 16;
const PATCH_CONCURRENCY = 16;

const textDecoder = new TextDecoder();

const decodeDeltaMeta = Schema.decodeUnknownOption(
  Schema.fromJsonString(LocalMirrorWorktreeDeltaMetaSchema),
);

const PersistedStandbyEntrySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    sha256: Schema.String,
    executable: Schema.Boolean,
    sizeBytes: Schema.Number,
    mtimeMs: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("dir"),
    mtimeMs: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    kind: Schema.Literal("symlink"),
    target: Schema.String,
    mtimeMs: Schema.optionalKey(Schema.Number),
  }),
]);

const PersistedStandbyMetadataSchema = Schema.Struct({
  version: Schema.Literal(1),
  projectId: Schema.String,
  environmentId: EnvironmentId,
  sourceWorkspaceRoot: Schema.String,
  baseCommitSha: Schema.optionalKey(Schema.String),
  baseManifestRev: Schema.optionalKey(Schema.Number),
  cowUsed: Schema.Boolean,
  estimatedBytes: Schema.Number,
  createdAtMs: Schema.Number,
  entries: Schema.Record(Schema.String, PersistedStandbyEntrySchema),
});

type PersistedStandbyMetadata = typeof PersistedStandbyMetadataSchema.Type;

const decodeStandbyMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedStandbyMetadataSchema),
);

const PersistedAncestorEntriesOnlySchema = Schema.Struct({
  entries: Schema.Record(Schema.String, PersistedStandbyEntrySchema),
});

const decodeAncestorEntriesOnly = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedAncestorEntriesOnlySchema),
);

export const STANDBY_META_DIR_NAME = ".standby-meta";

export interface LocalMirrorStandbyPoolOptions {
  readonly cacheRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly maxStandbyProjects?: number;
  readonly maxNonCowStandbyBytes?: number;
  readonly nowFn?: () => number;
  readonly probeCowSupport?: (stageDir: string) => Promise<boolean>;
  readonly cloneFileFn?: (srcPath: string, dstPath: string) => Promise<void>;
}

export interface WarmStandbyInput {
  readonly projectId: string;
  readonly environmentId: EnvironmentId;
  readonly sourceWorkspaceRoot: string;
  readonly sourceLocalPath: string;
  readonly baseCommitSha?: string;
  readonly baseManifestRev?: number;
  readonly ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>;
}

export interface StandbySiblingSource {
  readonly workspaceRoot: string;
  readonly localPath: string;
  readonly baseCommitSha?: string;
  readonly baseManifestRev?: number;
  readonly ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>;
}

export interface HydrateWorktreeInput {
  readonly projectId: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly targetLocalPath: string;
  readonly ancestor: Map<string, LocalMirrorEntrySnapshot>;
  readonly targetCommitSha?: string;
  readonly fallbackSibling?: StandbySiblingSource;
  readonly fetchDelta: (request: LocalMirrorWorktreeDeltaRequest) => Promise<Response | null>;
  readonly onFileBlobPatched?: (sha256: string, bytes: Uint8Array) => Promise<void>;
}

export type HydrateWorktreeResult =
  | {
      readonly ok: true;
      readonly hydrationSource: "standby-hit" | "standby-miss-cow";
      readonly appliedDeltas: number;
      readonly skippedLargeFiles: number;
      readonly skippedLargeFileEntries: readonly LocalMirrorSkippedLargeFile[];
      readonly targetCommitSha?: string;
      readonly targetManifestRev?: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface PrewarmWorktreeDeltaInput {
  readonly projectId: string;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly targetCommitSha?: string;
  readonly fallbackSibling?: StandbySiblingSource;
  readonly signal?: AbortSignal;
  readonly fetchDelta: (
    request: LocalMirrorWorktreeDeltaRequest,
    signal?: AbortSignal,
  ) => Promise<Response | null>;
}

export type PrewarmWorktreeDeltaResult =
  | { readonly status: "warmed"; readonly appliedDeltas: number }
  | { readonly status: "already-warm" }
  | { readonly status: "skipped-no-standby" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly reason: string };

interface ProjectActivity {
  openCount: number;
  lastActivityAt: number;
}

function shortHash4(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 4);
}

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

/** Matches `LocalMirrorCacheManager`'s `.meta/.standby-<slug>-<hash4>` naming convention. */
export function resolveStandbySlotName(projectId: string): string {
  return `.standby-${toReadableSlug(projectId, "proj", 32)}-${shortHash4(projectId)}`;
}

export function resolveStandbySlotPath(cacheRoot: string, projectId: string): string {
  return NodePath.join(cacheRoot, ".meta", resolveStandbySlotName(projectId));
}

export function resolveStandbyMetadataPath(cacheRoot: string, projectId: string): string {
  return NodePath.join(
    cacheRoot,
    ".meta",
    STANDBY_META_DIR_NAME,
    `${resolveStandbySlotName(projectId)}.json`,
  );
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(filePath);

    return true;
  } catch {
    return false;
  }
}

async function defaultProbeCowSupport(stageDir: string): Promise<boolean> {
  await NodeFSP.mkdir(stageDir, { recursive: true, mode: 0o700 });
  const token = NodeCrypto.randomUUID();
  const src = NodePath.join(stageDir, `.cow-probe-src-${token}`);
  const dst = NodePath.join(stageDir, `.cow-probe-dst-${token}`);

  try {
    await NodeFSP.writeFile(src, "x", { mode: 0o600 });
    await NodeFSP.copyFile(src, dst, NodeFS.constants.COPYFILE_FICLONE_FORCE);

    return true;
  } catch {
    return false;
  } finally {
    await Promise.all([
      NodeFSP.unlink(src).catch(() => undefined),
      NodeFSP.unlink(dst).catch(() => undefined),
    ]);
  }
}

async function defaultCloneFileCow(srcPath: string, dstPath: string): Promise<void> {
  await NodeFSP.copyFile(srcPath, dstPath, NodeFS.constants.COPYFILE_FICLONE);
}

async function runConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await fn(items[idx]!);
      }
    }),
  );
}

async function cloneDirectoryTreeCoW(input: {
  readonly srcDir: string;
  readonly dstDir: string;
  readonly platform: NodeJS.Platform;
  readonly cloneFileFn: (src: string, dst: string) => Promise<void>;
}): Promise<{ readonly fileCount: number; readonly estimatedBytes: number }> {
  await NodeFSP.mkdir(input.dstDir, { recursive: true, mode: 0o700 });

  const dirsToCreate: string[] = [];

  const filesToClone: Array<{
    readonly src: string;
    readonly dst: string;
    readonly mode: number;
    readonly sizeBytes: number;
  }> = [];

  const stack: Array<{ readonly src: string; readonly dst: string; readonly rel: string }> = [
    { src: input.srcDir, dst: input.dstDir, rel: "" },
  ];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let dirents;

    try {
      dirents = await NodeFSP.readdir(current.src, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;

      const name = dirent.name.normalize("NFC");
      const rel = current.rel.length === 0 ? name : `${current.rel}/${name}`;
      const srcChild = NodePath.join(current.src, dirent.name);
      const dstChild = NodePath.join(current.dst, dirent.name);

      if (dirent.isDirectory()) {
        if (isExcludedLocalMirrorDirectory(rel)) continue;
        dirsToCreate.push(dstChild);
        stack.push({ src: srcChild, dst: dstChild, rel });
        continue;
      }

      if (!dirent.isFile() || isExcludedLocalMirrorPath(rel)) continue;

      const st = await NodeFSP.lstat(srcChild).catch(() => null);

      if (st === null || !st.isFile()) continue;

      filesToClone.push({
        src: srcChild,
        dst: dstChild,
        mode: st.mode,
        sizeBytes: st.size,
      });
    }
  }

  await runConcurrent(dirsToCreate, CLONE_CONCURRENCY, (dir) =>
    NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 }).then(() => undefined),
  );

  let estimatedBytes = 0;

  await runConcurrent(filesToClone, CLONE_CONCURRENCY, async (file) => {
    await input.cloneFileFn(file.src, file.dst);

    if (input.platform !== "win32" && (file.mode & 0o111) !== 0) {
      await NodeFSP.chmod(file.dst, 0o755).catch(() => undefined);
    }

    estimatedBytes += file.sizeBytes;
  });

  return { fileCount: filesToClone.length, estimatedBytes };
}

async function scanDirectoryAncestor(
  rootDir: string,
  platform: NodeJS.Platform,
): Promise<Map<string, LocalMirrorEntrySnapshot>> {
  const entries = new Map<string, LocalMirrorEntrySnapshot>();
  const stack: Array<{ readonly abs: string; readonly rel: string }> = [{ abs: rootDir, rel: "" }];

  while (stack.length > 0) {
    const current = stack.pop()!;
    let dirents;

    try {
      dirents = await NodeFSP.readdir(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;

      const name = dirent.name.normalize("NFC");
      const rel = current.rel.length === 0 ? name : `${current.rel}/${name}`;
      const abs = NodePath.join(current.abs, dirent.name);

      if (dirent.isDirectory()) {
        if (isExcludedLocalMirrorDirectory(rel)) continue;

        const st = await NodeFSP.lstat(abs).catch(() => null);

        if (st?.isDirectory()) {
          entries.set(rel, { kind: "dir", mtimeMs: st.mtimeMs });
          stack.push({ abs, rel });
        }

        continue;
      }

      if (!dirent.isFile() || isExcludedLocalMirrorPath(rel)) continue;

      const [st, bytes] = await Promise.all([
        NodeFSP.lstat(abs).catch(() => null),
        NodeFSP.readFile(abs).catch(() => null),
      ]);

      if (st === null || bytes === null || !st.isFile()) continue;

      entries.set(rel, {
        kind: "file",
        sha256: sha256Hex(bytes),
        executable: platform === "win32" ? false : (st.mode & 0o111) !== 0,
        sizeBytes: bytes.byteLength,
        mtimeMs: st.mtimeMs,
      });
    }
  }

  return entries;
}

function estimateAncestorBytes(ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>): number {
  let total = 0;

  for (const entry of ancestor.values()) {
    if (entry.kind === "file") {
      total += Math.max(0, entry.sizeBytes);
    }
  }

  return total;
}

export async function writeRecycledStandbySlotMetadata(input: {
  readonly cacheRoot: string;
  readonly projectId: string;
  readonly environmentId: EnvironmentId;
  readonly sourceWorkspaceRoot: string;
  readonly slotPath: string;
  readonly ancestorMetaPath?: string;
  readonly estimatedBytes: number;
  readonly createdAtMs: number;
  readonly platform: NodeJS.Platform;
}): Promise<void> {
  let entriesObj: Record<string, LocalMirrorEntrySnapshot> | null = null;

  if (input.ancestorMetaPath !== undefined) {
    const candidateFiles = input.ancestorMetaPath.endsWith(".json")
      ? [input.ancestorMetaPath]
      : [NodePath.join(input.ancestorMetaPath, "ancestors.json")];

    for (const candidate of candidateFiles) {
      const raw = await NodeFSP.readFile(candidate, "utf8").catch(() => null);

      if (raw === null) continue;
      const decoded = decodeAncestorEntriesOnly(raw);

      if (Option.isSome(decoded)) {
        entriesObj = { ...decoded.value.entries };
        break;
      }
    }
  }

  if (entriesObj === null) {
    const scanned = await scanDirectoryAncestor(input.slotPath, input.platform);
    entriesObj = {};

    for (const [key, value] of scanned.entries()) {
      entriesObj[key] = value;
    }
  }

  const standbyMetaDir = NodePath.join(input.cacheRoot, ".meta", STANDBY_META_DIR_NAME);
  await NodeFSP.mkdir(standbyMetaDir, { recursive: true, mode: 0o700 });

  const meta: PersistedStandbyMetadata = {
    version: 1,
    projectId: input.projectId,
    environmentId: input.environmentId,
    sourceWorkspaceRoot: input.sourceWorkspaceRoot,
    cowUsed: true,
    estimatedBytes: Math.max(0, Math.floor(input.estimatedBytes)),
    createdAtMs: input.createdAtMs,
    entries: entriesObj,
  };

  const metaPath = resolveStandbyMetadataPath(input.cacheRoot, input.projectId);
  const tmpMeta = NodePath.join(standbyMetaDir, `.wino-stage-${NodeCrypto.randomUUID()}`);
  await NodeFSP.writeFile(tmpMeta, JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });
  await NodeFSP.rename(tmpMeta, metaPath);
}

function buildBaseEntriesFromAncestor(
  ancestor: ReadonlyMap<string, LocalMirrorEntrySnapshot>,
): readonly LocalMirrorWorktreeDeltaBaseEntry[] {
  const result: LocalMirrorWorktreeDeltaBaseEntry[] = [];

  for (const [relativePath, entry] of ancestor.entries()) {
    if (entry.kind === "file") {
      result.push({
        relativePath,
        sha256: entry.sha256,
        executable: entry.executable,
      });
    }
  }

  return result;
}

async function decodeDeltaResponse(response: Response): Promise<
  | {
      readonly ok: true;
      readonly meta: LocalMirrorWorktreeDeltaMeta;
      readonly records: readonly LocalMirrorWorktreeDeltaRecord[];
    }
  | { readonly ok: false; readonly reason: string }
> {
  const decoder = createWorktreeDeltaFrameDecoder();
  let meta: LocalMirrorWorktreeDeltaMeta | null = null;
  const records: LocalMirrorWorktreeDeltaRecord[] = [];
  let sawDone = false;

  const consumeChunk = (chunk: Uint8Array) => {
    const frames = decoder.push(chunk);

    for (const frame of frames) {
      if (frame.kind === LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META) {
        const raw = decodeWorktreeDeltaFramePayload(frame.encoding, frame.payload);
        const parsed = decodeDeltaMeta(textDecoder.decode(raw));

        if (Option.isSome(parsed)) {
          meta = parsed.value;
        }
      } else if (frame.kind === LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS) {
        const raw = decodeWorktreeDeltaFramePayload(frame.encoding, frame.payload);
        records.push(...decodeWorktreeDeltaRecords(raw));
      } else if (frame.kind === LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE) {
        sawDone = true;
      }
    }
  };

  try {
    if (response.body !== null) {
      const reader = response.body.getReader();

      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        if (value && value.byteLength > 0) {
          consumeChunk(value);
        }
      }
    } else {
      const bytes = new Uint8Array(await response.arrayBuffer());
      consumeChunk(bytes);
    }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : "Failed to decode worktree delta stream.",
    };
  }

  if (decoder.pendingBytes() !== 0 || !sawDone || meta === null) {
    return { ok: false, reason: "Incomplete or malformed worktree delta stream." };
  }

  return { ok: true, meta, records };
}

async function applyDeltaRecordsToWorkDir(input: {
  readonly workDir: string;
  readonly meta: LocalMirrorWorktreeDeltaMeta;
  readonly records: readonly LocalMirrorWorktreeDeltaRecord[];
  readonly ancestor: Map<string, LocalMirrorEntrySnapshot>;
  readonly platform: NodeJS.Platform;
  readonly onFileBlobPatched?: (sha256: string, bytes: Uint8Array) => Promise<void>;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const dirsToEnsure = new Set<string>(input.meta.dirs);

  for (const record of input.records) {
    if (record.op === LOCAL_MIRROR_DELTA_OP.DELETE) continue;

    const idx = record.relativePath.lastIndexOf("/");

    if (idx > 0) {
      dirsToEnsure.add(record.relativePath.slice(0, idx));
    }
  }

  const dirResults = await Promise.all(
    [...dirsToEnsure].map(async (dirRel): Promise<string | null> => {
      const child = resolveWorkspaceMirrorChildPath(input.workDir, dirRel);

      if (!child.ok) {
        return `Unsafe directory path in worktree delta: ${dirRel}`;
      }

      await NodeFSP.mkdir(child.localPath, { recursive: true, mode: 0o700 });
      input.ancestor.set(child.normalizedRelativePath, { kind: "dir", mtimeMs: Date.now() });

      return null;
    }),
  );

  const dirError = dirResults.find((err) => err !== null);

  if (dirError !== undefined && dirError !== null) {
    return { ok: false, reason: dirError };
  }

  let firstError: string | null = null;

  await runConcurrent(input.records, PATCH_CONCURRENCY, async (record) => {
    if (firstError !== null) return;

    const child = resolveWorkspaceMirrorChildPath(input.workDir, record.relativePath);

    if (!child.ok) {
      firstError = `Unsafe file path in worktree delta: ${record.relativePath}`;

      return;
    }

    if (record.op === LOCAL_MIRROR_DELTA_OP.DELETE) {
      await NodeFSP.unlink(child.localPath).catch(() => undefined);
      input.ancestor.delete(child.normalizedRelativePath);

      return;
    }

    if (record.op === LOCAL_MIRROR_DELTA_OP.CHMOD) {
      if (input.platform !== "win32") {
        await NodeFSP.chmod(child.localPath, record.executable ? 0o755 : 0o644).catch(
          () => undefined,
        );
      }

      const existing = input.ancestor.get(child.normalizedRelativePath);

      if (existing?.kind === "file") {
        input.ancestor.set(child.normalizedRelativePath, {
          ...existing,
          executable: record.executable,
        });
      }

      return;
    }

    let nextBytes: Uint8Array;

    try {
      if (record.op === LOCAL_MIRROR_DELTA_OP.FULL_RAW) {
        nextBytes = record.payload;
      } else if (record.op === LOCAL_MIRROR_DELTA_OP.FULL_ZSTD) {
        nextBytes = await decompressZstd(record.payload);
      } else if (record.op === LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD) {
        const baseBytes = await NodeFSP.readFile(child.localPath).catch(() => null);

        if (baseBytes === null) {
          firstError = `Missing base file for dictionary delta: ${record.relativePath}`;

          return;
        }

        if (record.baseSha256 !== undefined && sha256Hex(baseBytes) !== record.baseSha256) {
          firstError = `Base blob mismatch for dictionary delta: ${record.relativePath}`;

          return;
        }

        nextBytes = await decompressZstdWithDictionary(record.payload, baseBytes);
      } else {
        firstError = `Unsupported delta op for ${record.relativePath}`;

        return;
      }
    } catch (error) {
      firstError =
        error instanceof Error
          ? `Delta decompression failed for ${record.relativePath}: ${error.message}`
          : `Delta decompression failed for ${record.relativePath}`;

      return;
    }

    const actualSha = sha256Hex(nextBytes);

    if (actualSha !== record.sha256) {
      firstError = `Patched sha256 mismatch for ${record.relativePath}`;

      return;
    }

    // Unlink before writing so CoW-cloned files always get a fresh inode without mutating shared extents.
    const fileMode = input.platform !== "win32" && record.executable ? 0o755 : 0o644;
    let mtimeMs: number;

    if (nextBytes.byteLength <= 64 * 1024) {
      try {
        NodeFS.unlinkSync(child.localPath);
      } catch {
        // File may not exist yet for newly added worktree files.
      }

      NodeFS.writeFileSync(child.localPath, nextBytes, { mode: fileMode });
      mtimeMs = NodeFS.lstatSync(child.localPath).mtimeMs;
    } else {
      await NodeFSP.unlink(child.localPath).catch(() => undefined);
      await NodeFSP.writeFile(child.localPath, nextBytes, { mode: fileMode });
      mtimeMs = (await NodeFSP.lstat(child.localPath)).mtimeMs;
    }

    input.ancestor.set(child.normalizedRelativePath, {
      kind: "file",
      sha256: actualSha,
      executable: record.executable,
      sizeBytes: nextBytes.byteLength,
      mtimeMs,
    });

    if (input.onFileBlobPatched !== undefined) {
      void input.onFileBlobPatched(actualSha, nextBytes).catch(() => undefined);
    }
  });

  if (firstError !== null) {
    return { ok: false, reason: firstError };
  }

  return { ok: true };
}

export function createLocalMirrorStandbyPool(options: LocalMirrorStandbyPoolOptions) {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();

  const maxStandbyProjects = Math.max(
    1,
    Math.floor(options.maxStandbyProjects ?? DEFAULT_MAX_STANDBY_PROJECTS),
  );

  const maxNonCowStandbyBytes = Math.max(
    0,
    Math.floor(options.maxNonCowStandbyBytes ?? DEFAULT_MAX_NON_COW_STANDBY_BYTES),
  );

  const nowFn = options.nowFn ?? (() => Date.now());
  const probeCowSupportFn = options.probeCowSupport ?? defaultProbeCowSupport;
  const cloneFileFn = options.cloneFileFn ?? defaultCloneFileCow;

  const metaDir = NodePath.join(options.cacheRoot, ".meta");
  const stageDir = NodePath.join(metaDir, "stage");
  const standbyMetaDir = NodePath.join(metaDir, STANDBY_META_DIR_NAME);

  const projectActivity = new Map<string, ProjectActivity>();
  const activeStandbyMeta = new Map<string, PersistedStandbyMetadata>();
  const inFlightWarms = new Map<string, Promise<boolean>>();
  const pendingReplenishments = new Set<Promise<void>>();
  let cowSupportPromise: Promise<boolean> | null = null;
  let disposed = false;

  const metaFilePathForProject = (projectId: string): string =>
    NodePath.join(standbyMetaDir, `${resolveStandbySlotName(projectId)}.json`);

  const detectCowSupport = (): Promise<boolean> => {
    if (cowSupportPromise === null) {
      cowSupportPromise = probeCowSupportFn(stageDir).catch(() => false);
    }

    return cowSupportPromise;
  };

  const recordProjectActivity = (projectId: string): void => {
    const existing = projectActivity.get(projectId);
    const now = nowFn();

    if (existing !== undefined) {
      existing.openCount += 1;
      existing.lastActivityAt = now;
    } else {
      projectActivity.set(projectId, { openCount: 1, lastActivityAt: now });
    }
  };

  const activityScore = (projectId: string): number => {
    const act = projectActivity.get(projectId);

    if (act === undefined) return 0;

    return act.openCount * 1_000_000_000 + act.lastActivityAt;
  };

  const loadSlotMetadata = async (projectId: string): Promise<PersistedStandbyMetadata | null> => {
    const cached = activeStandbyMeta.get(projectId);

    if (cached !== undefined) return cached;

    const raw = await NodeFSP.readFile(metaFilePathForProject(projectId), "utf8").catch(() => null);

    if (raw === null) return null;

    const decoded = decodeStandbyMetadata(raw);

    if (Option.isNone(decoded)) return null;

    activeStandbyMeta.set(projectId, decoded.value);

    return decoded.value;
  };

  const removeStandbySlot = async (projectId: string): Promise<void> => {
    activeStandbyMeta.delete(projectId);
    const slotPath = resolveStandbySlotPath(options.cacheRoot, projectId);
    const metaPath = metaFilePathForProject(projectId);

    await Promise.all([
      NodeFSP.rm(slotPath, { recursive: true, force: true }).catch(() => undefined),
      NodeFSP.rm(metaPath, { force: true }).catch(() => undefined),
    ]);
  };

  const listActiveStandbyProjectIds = async (): Promise<string[]> => {
    const ids = new Set<string>();

    const diskMetaFiles = await NodeFSP.readdir(standbyMetaDir, { withFileTypes: true }).catch(
      () => [],
    );

    for (const file of diskMetaFiles) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;

      const raw = await NodeFSP.readFile(NodePath.join(standbyMetaDir, file.name), "utf8").catch(
        () => null,
      );

      if (raw === null) continue;
      const decoded = decodeStandbyMetadata(raw);

      if (Option.isSome(decoded) && !activeStandbyMeta.has(decoded.value.projectId)) {
        activeStandbyMeta.set(decoded.value.projectId, decoded.value);
      }
    }

    for (const projectId of activeStandbyMeta.keys()) {
      if (await pathExists(resolveStandbySlotPath(options.cacheRoot, projectId))) {
        ids.add(projectId);
      } else {
        activeStandbyMeta.delete(projectId);
      }
    }

    return [...ids];
  };

  const currentNonCowStandbyBytes = (): number => {
    let total = 0;

    for (const meta of activeStandbyMeta.values()) {
      if (!meta.cowUsed) {
        total += meta.estimatedBytes;
      }
    }

    return total;
  };

  const enforceStandbyCap = async (incomingProjectId: string): Promise<void> => {
    const existingIds = (await listActiveStandbyProjectIds()).filter(
      (id) => id !== incomingProjectId,
    );

    if (existingIds.length < maxStandbyProjects) return;

    existingIds.sort((a, b) => activityScore(a) - activityScore(b));

    while (existingIds.length >= maxStandbyProjects) {
      const victim = existingIds.shift();

      if (victim === undefined) break;
      await removeStandbySlot(victim);
    }
  };

  const hasStandby = async (projectId: string): Promise<boolean> =>
    pathExists(resolveStandbySlotPath(options.cacheRoot, projectId));

  const warmStandby = async (input: WarmStandbyInput): Promise<boolean> => {
    if (disposed) return false;

    const existingPromise = inFlightWarms.get(input.projectId);

    if (existingPromise !== undefined) return existingPromise;

    const run = (async (): Promise<boolean> => {
      recordProjectActivity(input.projectId);

      if (!(await pathExists(input.sourceLocalPath))) {
        return false;
      }

      const cowSupported = await detectCowSupport();
      const estimatedSourceBytes = estimateAncestorBytes(input.ancestor);

      if (!cowSupported) {
        const existingForProject = activeStandbyMeta.get(input.projectId);

        const existingBytesForProject = existingForProject?.cowUsed
          ? 0
          : (existingForProject?.estimatedBytes ?? 0);

        const projectedBytes =
          currentNonCowStandbyBytes() - existingBytesForProject + estimatedSourceBytes;

        if (projectedBytes > maxNonCowStandbyBytes) {
          return false;
        }
      }

      await enforceStandbyCap(input.projectId);

      await NodeFSP.mkdir(metaDir, { recursive: true, mode: 0o700 });
      await NodeFSP.mkdir(standbyMetaDir, { recursive: true, mode: 0o700 });

      const slotPath = resolveStandbySlotPath(options.cacheRoot, input.projectId);

      const stagingSlotDir = NodePath.join(metaDir, `.stage-standby-${NodeCrypto.randomUUID()}`);

      try {
        const cloned = await cloneDirectoryTreeCoW({
          srcDir: input.sourceLocalPath,
          dstDir: stagingSlotDir,
          platform,
          cloneFileFn,
        });

        if (disposed) {
          await NodeFSP.rm(stagingSlotDir, { recursive: true, force: true }).catch(() => undefined);

          return false;
        }

        // Replace any stale standby slot atomically via temp trash + rename.
        if (await pathExists(slotPath)) {
          const oldTrash = NodePath.join(metaDir, `.trash-${NodeCrypto.randomUUID()}`);
          await NodeFSP.rename(slotPath, oldTrash).catch(() =>
            NodeFSP.rm(slotPath, { recursive: true, force: true }).catch(() => undefined),
          );
          await NodeFSP.rm(oldTrash, { recursive: true, force: true }).catch(() => undefined);
        }

        await NodeFSP.rename(stagingSlotDir, slotPath);

        const entriesObj: Record<string, LocalMirrorEntrySnapshot> = {};

        for (const [key, value] of input.ancestor.entries()) {
          entriesObj[key] = value;
        }

        const meta: Types.Mutable<PersistedStandbyMetadata> = {
          version: 1,
          projectId: input.projectId,
          environmentId: input.environmentId,
          sourceWorkspaceRoot: input.sourceWorkspaceRoot,
          cowUsed: cowSupported,
          estimatedBytes: cloned.estimatedBytes,
          createdAtMs: nowFn(),
          entries: entriesObj,
        };

        if (input.baseCommitSha !== undefined) {
          meta.baseCommitSha = input.baseCommitSha;
        }

        if (input.baseManifestRev !== undefined) {
          meta.baseManifestRev = input.baseManifestRev;
        }

        const metaPath = metaFilePathForProject(input.projectId);
        const tmpMeta = NodePath.join(standbyMetaDir, `.wino-stage-${NodeCrypto.randomUUID()}`);
        await NodeFSP.writeFile(tmpMeta, JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });
        await NodeFSP.rename(tmpMeta, metaPath);
        activeStandbyMeta.set(input.projectId, meta);

        return true;
      } catch {
        await NodeFSP.rm(stagingSlotDir, { recursive: true, force: true }).catch(() => undefined);

        return false;
      }
    })();

    inFlightWarms.set(input.projectId, run);

    try {
      return await run;
    } finally {
      if (inFlightWarms.get(input.projectId) === run) {
        inFlightWarms.delete(input.projectId);
      }
    }
  };

  const scheduleReplenish = (input: WarmStandbyInput): void => {
    if (disposed) return;

    // Defer standby cloning past the current launch turn so CoW/copy I/O never competes with editor open.
    const promise = new Promise<void>((resolve) => {
      setTimeout(() => {
        if (disposed) {
          resolve();

          return;
        }

        void warmStandby({ ...input, ancestor: new Map(input.ancestor) })
          .then(() => resolve())
          .catch(() => resolve());
      }, 25);
    });

    pendingReplenishments.add(promise);
    void promise.finally(() => {
      pendingReplenishments.delete(promise);
    });
  };

  const claimStandby = async (
    projectId: string,
    environmentId: EnvironmentId,
    targetAncestor?: Map<string, LocalMirrorEntrySnapshot>,
  ): Promise<{
    readonly workDir: string;
    readonly sourceWorkspaceRoot?: string;
    readonly baseCommitSha?: string;
    readonly baseManifestRev?: number;
    readonly ancestor: Map<string, LocalMirrorEntrySnapshot>;
    readonly populateAncestor: () => void;
  } | null> => {
    const slotPath = resolveStandbySlotPath(options.cacheRoot, projectId);

    if (!(await pathExists(slotPath))) return null;

    const meta = await loadSlotMetadata(projectId);

    if (meta !== null && meta.environmentId !== environmentId) {
      return null;
    }

    await NodeFSP.mkdir(metaDir, { recursive: true, mode: 0o700 });
    const workDir = NodePath.join(metaDir, `.stage-wt-${NodeCrypto.randomUUID()}`);

    try {
      await NodeFSP.rename(slotPath, workDir);
    } catch (error) {
      if (error instanceof Error && errnoCode(error) === "ENOENT") return null;
      throw error;
    }

    activeStandbyMeta.delete(projectId);
    void NodeFSP.rm(metaFilePathForProject(projectId), { force: true }).catch(() => undefined);

    let ancestor: Map<string, LocalMirrorEntrySnapshot>;
    let populated = false;
    let populateAncestor: () => void;

    if (meta !== null) {
      ancestor = targetAncestor ?? new Map<string, LocalMirrorEntrySnapshot>();
      populateAncestor = () => {
        if (populated) return;
        populated = true;
        ancestor.clear();

        for (const [key, value] of Object.entries(meta.entries)) {
          ancestor.set(key, value);
        }
      };
    } else {
      // Recycled slot from LocalMirrorCacheManager without metadata -> scan once to build baseEntries.
      ancestor = await scanDirectoryAncestor(workDir, platform);
      populated = true;
      populateAncestor = () => undefined;
    }

    const claimed: Types.Mutable<{
      workDir: string;
      sourceWorkspaceRoot?: string;
      baseCommitSha?: string;
      baseManifestRev?: number;
      ancestor: Map<string, LocalMirrorEntrySnapshot>;
      populateAncestor: () => void;
    }> = {
      workDir,
      ancestor,
      populateAncestor,
    };

    if (meta?.sourceWorkspaceRoot !== undefined) {
      claimed.sourceWorkspaceRoot = meta.sourceWorkspaceRoot;
    }

    if (meta?.baseCommitSha !== undefined) {
      claimed.baseCommitSha = meta.baseCommitSha;
    }

    if (meta?.baseManifestRev !== undefined) {
      claimed.baseManifestRev = meta.baseManifestRev;
    }

    return claimed;
  };

  const hydrateWorktree = async (input: HydrateWorktreeInput): Promise<HydrateWorktreeResult> => {
    recordProjectActivity(input.projectId);
    const claimed = await claimStandby(input.projectId, input.environmentId, input.ancestor);

    let workDir: string;
    let baseAncestor: Map<string, LocalMirrorEntrySnapshot>;
    let hydrationSource: "standby-hit" | "standby-miss-cow";
    let deltaResponse: Response | null;

    if (claimed !== null) {
      hydrationSource = "standby-hit";
      workDir = claimed.workDir;
      baseAncestor = claimed.ancestor;

      const deltaReq: Types.Mutable<LocalMirrorWorktreeDeltaRequest> = {
        workspaceRoot: input.workspaceRoot,
      };

      // When baseCommitSha is known, the server computes git diff --raw <baseCommitSha> in <5 ms;
      // omit the 10k-entry baseEntries manifest to avoid multi-megabyte JSON round-trips.
      if (claimed.baseCommitSha === undefined) {
        claimed.populateAncestor();
        deltaReq.baseEntries = buildBaseEntriesFromAncestor(baseAncestor);
      }

      if (claimed.sourceWorkspaceRoot !== undefined) {
        deltaReq.baseWorkspaceRoot = claimed.sourceWorkspaceRoot;
      }

      if (claimed.baseCommitSha !== undefined) {
        deltaReq.baseCommitSha = claimed.baseCommitSha;
      }

      if (claimed.baseManifestRev !== undefined) {
        deltaReq.baseManifestRev = claimed.baseManifestRev;
      }

      if (input.targetCommitSha !== undefined) {
        deltaReq.targetCommitSha = input.targetCommitSha;
      }

      // Kick off the HTTP delta request BEFORE populating the 10k-entry ancestor map so both overlap.
      const deltaFetchPromise = input.fetchDelta(deltaReq);
      claimed.populateAncestor();
      deltaResponse = await deltaFetchPromise;
    } else if (
      input.fallbackSibling !== undefined &&
      (await pathExists(input.fallbackSibling.localPath))
    ) {
      hydrationSource = "standby-miss-cow";
      await NodeFSP.mkdir(metaDir, { recursive: true, mode: 0o700 });
      workDir = NodePath.join(metaDir, `.stage-wt-${NodeCrypto.randomUUID()}`);
      baseAncestor = new Map(input.fallbackSibling.ancestor);

      const deltaReq: Types.Mutable<LocalMirrorWorktreeDeltaRequest> = {
        workspaceRoot: input.workspaceRoot,
        baseWorkspaceRoot: input.fallbackSibling.workspaceRoot,
      };

      if (input.fallbackSibling.baseCommitSha === undefined) {
        deltaReq.baseEntries = buildBaseEntriesFromAncestor(baseAncestor);
      }

      if (input.fallbackSibling.baseCommitSha !== undefined) {
        deltaReq.baseCommitSha = input.fallbackSibling.baseCommitSha;
      }

      if (input.fallbackSibling.baseManifestRev !== undefined) {
        deltaReq.baseManifestRev = input.fallbackSibling.baseManifestRev;
      }

      if (input.targetCommitSha !== undefined) {
        deltaReq.targetCommitSha = input.targetCommitSha;
      }

      // Standby miss: overlap local COPYFILE_FICLONE cloning in parallel with 1-RTT /worktree-delta fetch!
      try {
        [, deltaResponse] = await Promise.all([
          cloneDirectoryTreeCoW({
            srcDir: input.fallbackSibling.localPath,
            dstDir: workDir,
            platform,
            cloneFileFn,
          }),
          input.fetchDelta(deltaReq),
        ]);
      } catch (error) {
        await NodeFSP.rm(workDir, { recursive: true, force: true }).catch(() => undefined);

        return {
          ok: false,
          reason: error instanceof Error ? error.message : "Failed to clone sibling worktree.",
        };
      }
    } else {
      return { ok: false, reason: "No standby slot or sibling project mirror available." };
    }

    if (deltaResponse === null || !deltaResponse.ok) {
      await NodeFSP.rm(workDir, { recursive: true, force: true }).catch(() => undefined);

      return {
        ok: false,
        reason:
          deltaResponse === null
            ? "No authenticated connection available for worktree delta."
            : `Worktree delta endpoint returned HTTP ${deltaResponse.status}.`,
      };
    }

    const decoded = await decodeDeltaResponse(deltaResponse);

    if (!decoded.ok) {
      await NodeFSP.rm(workDir, { recursive: true, force: true }).catch(() => undefined);

      return decoded;
    }

    const patchInput: Types.Mutable<Parameters<typeof applyDeltaRecordsToWorkDir>[0]> = {
      workDir,
      meta: decoded.meta,
      records: decoded.records,
      ancestor: baseAncestor,
      platform,
    };

    if (input.onFileBlobPatched !== undefined) {
      patchInput.onFileBlobPatched = input.onFileBlobPatched;
    }

    const patched = await applyDeltaRecordsToWorkDir(patchInput);

    if (!patched.ok) {
      await NodeFSP.rm(workDir, { recursive: true, force: true }).catch(() => undefined);

      return patched;
    }

    try {
      await NodeFSP.mkdir(NodePath.dirname(input.targetLocalPath), {
        recursive: true,
        mode: 0o700,
      });

      if (await pathExists(input.targetLocalPath)) {
        const trashOld = NodePath.join(metaDir, `.trash-${NodeCrypto.randomUUID()}`);
        await NodeFSP.rename(input.targetLocalPath, trashOld).catch(() =>
          NodeFSP.rm(input.targetLocalPath, { recursive: true, force: true }).catch(
            () => undefined,
          ),
        );
        await NodeFSP.rm(trashOld, { recursive: true, force: true }).catch(() => undefined);
      }

      // Single atomic rename exposes the fully patched worktree instantaneously!
      await NodeFSP.rename(workDir, input.targetLocalPath);
    } catch (error) {
      await NodeFSP.rm(workDir, { recursive: true, force: true }).catch(() => undefined);

      return {
        ok: false,
        reason: error instanceof Error ? error.message : "Failed to promote patched worktree.",
      };
    }

    if (baseAncestor !== input.ancestor) {
      input.ancestor.clear();

      for (const [key, value] of baseAncestor.entries()) {
        input.ancestor.set(key, value);
      }
    }

    // Asynchronously replenish the standby slot from the freshly materialized worktree!
    // scheduleReplenish snapshots the ancestor map after the 25 ms launch turn.
    const replenishInput: Types.Mutable<WarmStandbyInput> = {
      projectId: input.projectId,
      environmentId: input.environmentId,
      sourceWorkspaceRoot: input.workspaceRoot,
      sourceLocalPath: input.targetLocalPath,
      ancestor: input.ancestor,
    };

    if (decoded.meta.targetCommitSha !== undefined) {
      replenishInput.baseCommitSha = decoded.meta.targetCommitSha;
    }

    if (decoded.meta.targetManifestRev !== undefined) {
      replenishInput.baseManifestRev = decoded.meta.targetManifestRev;
    }

    scheduleReplenish(replenishInput);

    const result: Types.Mutable<Extract<HydrateWorktreeResult, { readonly ok: true }>> = {
      ok: true,
      hydrationSource,
      appliedDeltas: decoded.records.length,
      skippedLargeFiles: decoded.meta.skippedLargeFiles.length,
      skippedLargeFileEntries: decoded.meta.skippedLargeFiles,
    };

    if (decoded.meta.targetCommitSha !== undefined) {
      result.targetCommitSha = decoded.meta.targetCommitSha;
    }

    if (decoded.meta.targetManifestRev !== undefined) {
      result.targetManifestRev = decoded.meta.targetManifestRev;
    }

    return result;
  };

  const prewarmWorktreeDelta = async (
    input: PrewarmWorktreeDeltaInput,
  ): Promise<PrewarmWorktreeDeltaResult> => {
    if (disposed || input.signal?.aborted) {
      return { status: "cancelled" };
    }

    const slotPath = resolveStandbySlotPath(options.cacheRoot, input.projectId);
    const slotExists = await pathExists(slotPath);
    const slotMeta = slotExists ? await loadSlotMetadata(input.projectId) : null;

    if (
      slotExists &&
      slotMeta !== null &&
      slotMeta.environmentId === input.environmentId &&
      slotMeta.sourceWorkspaceRoot === input.workspaceRoot &&
      (input.targetCommitSha === undefined || slotMeta.baseCommitSha === input.targetCommitSha)
    ) {
      return { status: "already-warm" };
    }

    let baseDir: string;
    let baseAncestor: Map<string, LocalMirrorEntrySnapshot>;
    let baseWorkspaceRoot: string | undefined;
    let baseCommitSha: string | undefined;
    let baseManifestRev: number | undefined;

    if (slotExists && (slotMeta === null || slotMeta.environmentId === input.environmentId)) {
      baseDir = slotPath;

      if (slotMeta !== null) {
        baseAncestor = new Map<string, LocalMirrorEntrySnapshot>();

        for (const [key, value] of Object.entries(slotMeta.entries)) {
          baseAncestor.set(key, value);
        }

        baseWorkspaceRoot = slotMeta.sourceWorkspaceRoot;
        baseCommitSha = slotMeta.baseCommitSha;
        baseManifestRev = slotMeta.baseManifestRev;
      } else {
        baseAncestor = await scanDirectoryAncestor(slotPath, platform);
      }
    } else if (
      input.fallbackSibling !== undefined &&
      (await pathExists(input.fallbackSibling.localPath))
    ) {
      baseDir = input.fallbackSibling.localPath;
      baseAncestor = new Map(input.fallbackSibling.ancestor);
      baseWorkspaceRoot = input.fallbackSibling.workspaceRoot;
      baseCommitSha = input.fallbackSibling.baseCommitSha;
      baseManifestRev = input.fallbackSibling.baseManifestRev;
    } else {
      return { status: "skipped-no-standby" };
    }

    if (disposed || input.signal?.aborted) {
      return { status: "cancelled" };
    }

    const cowSupported = await detectCowSupport();

    if (!cowSupported) {
      const existingForProject = activeStandbyMeta.get(input.projectId);

      const existingBytesForProject = existingForProject?.cowUsed
        ? 0
        : (existingForProject?.estimatedBytes ?? 0);

      const projectedBytes =
        currentNonCowStandbyBytes() - existingBytesForProject + estimateAncestorBytes(baseAncestor);

      if (projectedBytes > maxNonCowStandbyBytes) {
        return { status: "skipped-no-standby" };
      }
    }

    const deltaReq: Types.Mutable<LocalMirrorWorktreeDeltaRequest> = {
      workspaceRoot: input.workspaceRoot,
      baseEntries: buildBaseEntriesFromAncestor(baseAncestor),
    };

    if (baseWorkspaceRoot !== undefined) {
      deltaReq.baseWorkspaceRoot = baseWorkspaceRoot;
    }

    if (baseCommitSha !== undefined) {
      deltaReq.baseCommitSha = baseCommitSha;
    }

    if (baseManifestRev !== undefined) {
      deltaReq.baseManifestRev = baseManifestRev;
    }

    if (input.targetCommitSha !== undefined) {
      deltaReq.targetCommitSha = input.targetCommitSha;
    }

    let deltaResponse: Response | null;

    try {
      deltaResponse = await input.fetchDelta(deltaReq, input.signal);
    } catch (error) {
      if (
        disposed ||
        input.signal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        return { status: "cancelled" };
      }

      return {
        status: "failed",
        reason: error instanceof Error ? error.message : "Failed to fetch worktree delta.",
      };
    }

    if (disposed || input.signal?.aborted) {
      return { status: "cancelled" };
    }

    if (deltaResponse === null || !deltaResponse.ok) {
      return {
        status: "failed",
        reason:
          deltaResponse === null
            ? "No authenticated connection available for worktree delta."
            : `Worktree delta endpoint returned HTTP ${deltaResponse.status}.`,
      };
    }

    const decoded = await decodeDeltaResponse(deltaResponse);

    if (disposed || input.signal?.aborted) {
      return { status: "cancelled" };
    }

    if (!decoded.ok) {
      return { status: "failed", reason: decoded.reason };
    }

    await enforceStandbyCap(input.projectId);
    await NodeFSP.mkdir(metaDir, { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(standbyMetaDir, { recursive: true, mode: 0o700 });

    const stagingSlotDir = NodePath.join(
      metaDir,
      `.stage-prewarm-standby-${NodeCrypto.randomUUID()}`,
    );

    try {
      const cloned = await cloneDirectoryTreeCoW({
        srcDir: baseDir,
        dstDir: stagingSlotDir,
        platform,
        cloneFileFn,
      });

      if (disposed || input.signal?.aborted) {
        await NodeFSP.rm(stagingSlotDir, { recursive: true, force: true }).catch(() => undefined);

        return { status: "cancelled" };
      }

      const patched = await applyDeltaRecordsToWorkDir({
        workDir: stagingSlotDir,
        meta: decoded.meta,
        records: decoded.records,
        ancestor: baseAncestor,
        platform,
      });

      if (disposed || input.signal?.aborted) {
        await NodeFSP.rm(stagingSlotDir, { recursive: true, force: true }).catch(() => undefined);

        return { status: "cancelled" };
      }

      if (!patched.ok) {
        await NodeFSP.rm(stagingSlotDir, { recursive: true, force: true }).catch(() => undefined);

        return { status: "failed", reason: patched.reason };
      }

      if (await pathExists(slotPath)) {
        const oldTrash = NodePath.join(metaDir, `.trash-${NodeCrypto.randomUUID()}`);
        await NodeFSP.rename(slotPath, oldTrash).catch(() =>
          NodeFSP.rm(slotPath, { recursive: true, force: true }).catch(() => undefined),
        );
        await NodeFSP.rm(oldTrash, { recursive: true, force: true }).catch(() => undefined);
      }

      await NodeFSP.rename(stagingSlotDir, slotPath);

      const entriesObj: Record<string, LocalMirrorEntrySnapshot> = {};

      for (const [key, value] of baseAncestor.entries()) {
        entriesObj[key] = value;
      }

      const meta: Types.Mutable<PersistedStandbyMetadata> = {
        version: 1,
        projectId: input.projectId,
        environmentId: input.environmentId,
        sourceWorkspaceRoot: input.workspaceRoot,
        cowUsed: cowSupported,
        estimatedBytes: Math.max(cloned.estimatedBytes, estimateAncestorBytes(baseAncestor)),
        createdAtMs: nowFn(),
        entries: entriesObj,
      };

      const nextCommitSha = decoded.meta.targetCommitSha ?? input.targetCommitSha;

      if (nextCommitSha !== undefined) {
        meta.baseCommitSha = nextCommitSha;
      }

      if (decoded.meta.targetManifestRev !== undefined) {
        meta.baseManifestRev = decoded.meta.targetManifestRev;
      }

      const metaPath = metaFilePathForProject(input.projectId);
      const tmpMeta = NodePath.join(standbyMetaDir, `.wino-stage-${NodeCrypto.randomUUID()}`);
      await NodeFSP.writeFile(tmpMeta, JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });
      await NodeFSP.rename(tmpMeta, metaPath);
      activeStandbyMeta.set(input.projectId, meta);
      recordProjectActivity(input.projectId);

      return { status: "warmed", appliedDeltas: decoded.records.length };
    } catch (error) {
      await NodeFSP.rm(stagingSlotDir, { recursive: true, force: true }).catch(() => undefined);

      if (
        disposed ||
        input.signal?.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        return { status: "cancelled" };
      }

      return {
        status: "failed",
        reason: error instanceof Error ? error.message : "Failed to pre-warm worktree delta.",
      };
    }
  };

  const awaitPendingReplenishments = async (): Promise<void> => {
    while (pendingReplenishments.size > 0 || inFlightWarms.size > 0) {
      await Promise.all([...pendingReplenishments, ...inFlightWarms.values()]);
    }
  };

  const dispose = async (): Promise<void> => {
    disposed = true;
    await awaitPendingReplenishments().catch(() => undefined);
  };

  return {
    hasStandby,
    warmStandby,
    scheduleReplenish,
    hydrateWorktree,
    prewarmWorktreeDelta,
    recordProjectActivity,
    awaitPendingReplenishments,
    dispose,
  };
}
