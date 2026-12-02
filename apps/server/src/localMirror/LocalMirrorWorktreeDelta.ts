// @effect-diagnostics nodeBuiltinImport:off -- Runs git diff/cat-file and fenced O_NOFOLLOW reads to stream per-file Zstd dictionary deltas.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES,
  LocalMirrorWorktreeDeltaMetaSchema,
  type LocalMirrorSkippedLargeFile,
  type LocalMirrorWorktreeDeltaBaseEntry,
  type LocalMirrorWorktreeDeltaMeta,
  type LocalMirrorWorktreeDeltaRequest,
} from "@t3tools/contracts";
import {
  compressZstd,
  compressZstdWithDictionary,
  encodeWorktreeDeltaFrame,
  encodeWorktreeDeltaRecords,
  LOCAL_MIRROR_DELTA_OP,
  LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND,
  type LocalMirrorWorktreeDeltaRecord,
} from "@t3tools/shared/localMirrorDictDelta";
import {
  isExcludedLocalMirrorDirectory,
  isExcludedLocalMirrorPath,
  isPrecompressedLocalMirrorPath,
} from "@t3tools/shared/localMirrorFilter";
import { dedupeLeafDirectories } from "@t3tools/shared/localMirrorPack";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";

import * as LocalMirrorPackCache from "./LocalMirrorPackCache.ts";
import * as LocalMirrorWorkspaceFence from "./LocalMirrorWorkspaceFence.ts";

const GIT_COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const ZERO_SHA256 = "0".repeat(64);
const ZERO_GIT_OID = "0".repeat(40);
const GIT_CAT_FILE_MAX_BUFFER = 128 * 1024 * 1024;
const DELTA_RECORD_BATCH_SIZE = 128;
const DELTA_RECORD_BATCH_BYTES = 2 * 1024 * 1024;
const DELTA_ENCODE_CONCURRENCY = 16;
const READ_CONCURRENCY = 16;

const textEncoder = new TextEncoder();

const encodeDeltaMetaJson = Schema.encodeSync(
  Schema.fromJsonString(LocalMirrorWorktreeDeltaMetaSchema),
);

export class LocalMirrorWorktreeDeltaInvalidInputError extends Schema.TaggedError<LocalMirrorWorktreeDeltaInvalidInputError>()(
  "LocalMirrorWorktreeDeltaInvalidInputError",
  {
    field: Schema.Literals(["baseCommitSha", "targetCommitSha"]),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid Local Mirror worktree delta '${this.field}': ${this.reason}.`;
  }
}

export class LocalMirrorWorktreeDeltaIoError extends Schema.TaggedError<LocalMirrorWorktreeDeltaIoError>()(
  "LocalMirrorWorktreeDeltaIoError",
  {
    workspaceRoot: Schema.String,
    operation: Schema.Literals(["git", "readdir", "read", "stat", "compress"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Local Mirror worktree delta '${this.operation}' failed for '${this.workspaceRoot}'.`;
  }
}

export type LocalMirrorWorktreeDeltaError =
  | LocalMirrorWorkspaceFence.LocalMirrorFenceError
  | LocalMirrorWorktreeDeltaInvalidInputError
  | LocalMirrorWorktreeDeltaIoError;

export interface LocalMirrorWorktreeDeltaStreamResult {
  readonly deltaCount: number;
  readonly stream: Stream.Stream<Uint8Array, LocalMirrorWorktreeDeltaError>;
}

export class LocalMirrorWorktreeDelta extends Context.Service<
  LocalMirrorWorktreeDelta,
  {
    readonly computeDeltaStream: (
      input: LocalMirrorWorktreeDeltaRequest,
    ) => Effect.Effect<LocalMirrorWorktreeDeltaStreamResult, LocalMirrorWorktreeDeltaError>;
  }
>()("wino/localMirror/LocalMirrorWorktreeDelta") {}

interface ScannedTreeFile {
  readonly relativePath: string;
  readonly absPath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly executable: boolean;
  readonly sha256: string;
}

interface ScannedTree {
  readonly files: Map<string, ScannedTreeFile>;
  readonly dirs: string[];
  readonly skippedLargeFiles: LocalMirrorSkippedLargeFile[];
}

interface GitRawDiffEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldOid: string;
  readonly newOid: string;
  readonly status: "A" | "M" | "D";
  readonly relativePath: string;
}

function sha256Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function errnoCode(cause: unknown): string | undefined {
  return Predicate.isObject(cause) && "code" in cause && Predicate.isString(cause.code)
    ? cause.code
    : undefined;
}

function isExecutableGitMode(mode: string): boolean {
  return mode === "100755";
}

function isRegularGitMode(mode: string): boolean {
  return mode === "100644" || mode === "100755";
}

function execGitBuffer(cwd: string, args: readonly string[], input?: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = NodeChildProcess.spawn("git", args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalStdout = 0;

    child.stdout.on("data", (chunk: Buffer) => {
      totalStdout += chunk.byteLength;

      if (totalStdout > GIT_CAT_FILE_MAX_BUFFER) {
        child.kill();
        reject(new Error("git output exceeded maximum buffer size"));

        return;
      }

      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 16) {
        stderrChunks.push(chunk);
      }
    });

    child.on("error", reject);

    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdoutChunks));
      } else {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(new Error(`git ${args[0] ?? ""} exited with code ${String(code)}: ${stderrText}`));
      }
    });

    if (input !== undefined) {
      child.stdin.write(input);
    }

    child.stdin.end();
  });
}

function parseGitRawDiffZ(output: Buffer): readonly GitRawDiffEntry[] {
  const entries: GitRawDiffEntry[] = [];
  let offset = 0;

  while (offset < output.byteLength) {
    const nulMeta = output.indexOf(0x00, offset);

    if (nulMeta === -1) break;

    const metaStr = output.subarray(offset, nulMeta).toString("utf8");
    offset = nulMeta + 1;

    const nulPath = output.indexOf(0x00, offset);

    if (nulPath === -1) break;

    const rawPath = output.subarray(offset, nulPath).toString("utf8");
    offset = nulPath + 1;

    if (!metaStr.startsWith(":")) continue;

    const parts = metaStr.slice(1).split(" ");

    if (parts.length < 5) continue;

    const oldMode = parts[0]!;
    const newMode = parts[1]!;
    const oldOid = parts[2]!;
    const newOid = parts[3]!;
    const statusChar = parts[4]!.slice(0, 1);

    if (statusChar !== "A" && statusChar !== "M" && statusChar !== "D") {
      continue;
    }

    const relativePath = rawPath.replace(/\\/g, "/").normalize("NFC");

    if (relativePath.length === 0 || isExcludedLocalMirrorPath(relativePath)) {
      continue;
    }

    if (
      (statusChar === "A" && !isRegularGitMode(newMode)) ||
      (statusChar === "D" && !isRegularGitMode(oldMode)) ||
      (statusChar === "M" && !isRegularGitMode(newMode))
    ) {
      continue;
    }

    entries.push({
      oldMode,
      newMode,
      oldOid,
      newOid,
      status: statusChar,
      relativePath,
    });
  }

  return entries;
}

function parseGitNulPathList(output: Buffer): readonly string[] {
  const paths: string[] = [];
  let offset = 0;

  while (offset < output.byteLength) {
    const nul = output.indexOf(0x00, offset);
    const end = nul === -1 ? output.byteLength : nul;

    if (end > offset) {
      const rel = output
        .subarray(offset, end)
        .toString("utf8")
        .replace(/\\/g, "/")
        .normalize("NFC");

      if (rel.length > 0 && !isExcludedLocalMirrorPath(rel)) {
        paths.push(rel);
      }
    }

    if (nul === -1) break;
    offset = nul + 1;
  }

  return paths;
}

async function fetchGitBlobsBatch(
  cwd: string,
  specs: readonly string[],
): Promise<Map<string, Uint8Array>> {
  const blobs = new Map<string, Uint8Array>();
  const uniqueSpecs = [...new Set(specs)];

  if (uniqueSpecs.length === 0) return blobs;

  const rawBatch = await execGitBuffer(cwd, ["cat-file", "--batch"], `${uniqueSpecs.join("\n")}\n`);
  let offset = 0;

  for (const spec of uniqueSpecs) {
    const nl = rawBatch.indexOf(0x0a, offset);

    if (nl === -1) break;

    const header = rawBatch.subarray(offset, nl).toString("utf8");
    offset = nl + 1;

    if (header.endsWith(" missing")) {
      continue;
    }

    const parts = header.split(" ");
    const size = Number(parts[2]);

    if (!Number.isSafeInteger(size) || size < 0 || offset + size > rawBatch.byteLength) {
      break;
    }

    blobs.set(spec, new Uint8Array(rawBatch.subarray(offset, offset + size)));
    offset += size + 1; // trailing LF
  }

  return blobs;
}

async function readRegularFileNoFollow(
  absPath: string,
  maxBytes: number,
): Promise<
  | {
      readonly kind: "ok";
      readonly bytes: Uint8Array;
      readonly executable: boolean;
      readonly mtimeMs: number;
    }
  | { readonly kind: "too-large"; readonly sizeBytes: number; readonly mtimeMs: number }
  | { readonly kind: "skip" }
> {
  const openFlags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);

  let handle: NodeFSP.FileHandle;

  try {
    handle = await NodeFSP.open(absPath, openFlags);
  } catch (error) {
    const code = errnoCode(error);

    if (code === "ENOENT" || code === "ELOOP" || code === "EMLINK" || code === "EISDIR") {
      return { kind: "skip" };
    }

    throw error;
  }

  try {
    const stat = await handle.stat();

    if (!stat.isFile()) return { kind: "skip" };

    if (stat.size > maxBytes) {
      return { kind: "too-large", sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
    }

    if (stat.size === 0) {
      return {
        kind: "ok",
        bytes: new Uint8Array(0),
        executable: (stat.mode & 0o111) !== 0,
        mtimeMs: stat.mtimeMs,
      };
    }

    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;

    while (offset < stat.size) {
      const { bytesRead } = await handle.read(buffer, offset, stat.size - offset, offset);

      if (bytesRead === 0) break;
      offset += bytesRead;
    }

    return {
      kind: "ok",
      bytes: new Uint8Array(buffer.buffer, buffer.byteOffset, offset),
      executable: (stat.mode & 0o111) !== 0,
      mtimeMs: stat.mtimeMs,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function scanWorkspaceTree(
  path: Path.Path,
  realRoot: string,
  maxBulkFileBytes: number,
): Promise<ScannedTree> {
  const files = new Map<string, ScannedTreeFile>();
  const dirs: string[] = [];
  const skippedLargeFiles: LocalMirrorSkippedLargeFile[] = [];
  const pendingFiles: Array<{ readonly abs: string; readonly rel: string }> = [];

  const stack: Array<{ readonly abs: string; readonly rel: string }> = [{ abs: realRoot, rel: "" }];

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
      const abs = path.join(current.abs, dirent.name);

      if (dirent.isDirectory()) {
        if (isExcludedLocalMirrorDirectory(rel)) continue;
        dirs.push(rel);
        stack.push({ abs, rel });
        continue;
      }

      if (!dirent.isFile() || isExcludedLocalMirrorPath(rel)) continue;

      pendingFiles.push({ abs, rel });
    }
  }

  for (let i = 0; i < pendingFiles.length; i += READ_CONCURRENCY) {
    const batch = pendingFiles.slice(i, i + READ_CONCURRENCY);

    await Promise.all(
      batch.map(async (item) => {
        const read = await readRegularFileNoFollow(item.abs, maxBulkFileBytes);

        if (read.kind === "too-large") {
          skippedLargeFiles.push({
            relativePath: item.rel,
            sizeBytes: read.sizeBytes,
            mtimeMs: read.mtimeMs,
          });

          return;
        }

        if (read.kind !== "ok") return;

        files.set(item.rel, {
          relativePath: item.rel,
          absPath: item.abs,
          sizeBytes: read.bytes.byteLength,
          mtimeMs: read.mtimeMs,
          executable: read.executable,
          sha256: sha256Hex(read.bytes),
        });
      }),
    );
  }

  return { files, dirs, skippedLargeFiles };
}

async function encodeAddedOrReplacedRecord(input: {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly executable: boolean;
}): Promise<LocalMirrorWorktreeDeltaRecord> {
  if (input.bytes.byteLength === 0 || isPrecompressedLocalMirrorPath(input.relativePath)) {
    return {
      op: LOCAL_MIRROR_DELTA_OP.FULL_RAW,
      relativePath: input.relativePath,
      sha256: input.sha256,
      executable: input.executable,
      payload: input.bytes,
    };
  }

  const compressed = await compressZstd(input.bytes, { level: 3 });

  if (compressed.byteLength < input.bytes.byteLength) {
    return {
      op: LOCAL_MIRROR_DELTA_OP.FULL_ZSTD,
      relativePath: input.relativePath,
      sha256: input.sha256,
      executable: input.executable,
      payload: compressed,
    };
  }

  return {
    op: LOCAL_MIRROR_DELTA_OP.FULL_RAW,
    relativePath: input.relativePath,
    sha256: input.sha256,
    executable: input.executable,
    payload: input.bytes,
  };
}

async function encodeModifiedRecordWithDict(input: {
  readonly relativePath: string;
  readonly oldBytes: Uint8Array;
  readonly oldSha256: string;
  readonly newBytes: Uint8Array;
  readonly newSha256: string;
  readonly executable: boolean;
}): Promise<LocalMirrorWorktreeDeltaRecord> {
  if (input.newBytes.byteLength === 0) {
    return {
      op: LOCAL_MIRROR_DELTA_OP.FULL_RAW,
      relativePath: input.relativePath,
      sha256: input.newSha256,
      executable: input.executable,
      payload: input.newBytes,
    };
  }

  const dictDelta = await compressZstdWithDictionary(input.newBytes, input.oldBytes, { level: 3 });

  if (dictDelta.byteLength < input.newBytes.byteLength) {
    return {
      op: LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD,
      relativePath: input.relativePath,
      sha256: input.newSha256,
      baseSha256: input.oldSha256,
      executable: input.executable,
      payload: dictDelta,
    };
  }

  return encodeAddedOrReplacedRecord({
    relativePath: input.relativePath,
    bytes: input.newBytes,
    sha256: input.newSha256,
    executable: input.executable,
  });
}

function buildFramedDeltaChunks(
  meta: LocalMirrorWorktreeDeltaMeta,
  records: readonly LocalMirrorWorktreeDeltaRecord[],
): readonly Uint8Array[] {
  const chunks: Uint8Array[] = [];
  const metaBytes = textEncoder.encode(encodeDeltaMetaJson(meta));

  chunks.push(
    encodeWorktreeDeltaFrame(LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META, metaBytes, {
      compress: true,
    }),
  );

  let batch: LocalMirrorWorktreeDeltaRecord[] = [];
  let batchBytes = 0;

  const flushBatch = () => {
    if (batch.length === 0) return;

    chunks.push(
      encodeWorktreeDeltaFrame(
        LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS,
        encodeWorktreeDeltaRecords(batch),
      ),
    );
    batch = [];
    batchBytes = 0;
  };

  for (const record of records) {
    const estBytes = record.payload.byteLength + record.relativePath.length + 72;

    if (
      batch.length >= DELTA_RECORD_BATCH_SIZE ||
      (batch.length > 0 && batchBytes + estBytes > DELTA_RECORD_BATCH_BYTES)
    ) {
      flushBatch();
    }

    batch.push(record);
    batchBytes += estBytes;
  }

  flushBatch();

  chunks.push(
    encodeWorktreeDeltaFrame(LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE, new Uint8Array(0)),
  );

  return chunks;
}

const make = Effect.fn("LocalMirrorWorktreeDelta.make")(function* () {
  const path = yield* Path.Path;
  const fence = yield* LocalMirrorWorkspaceFence.LocalMirrorWorkspaceFence;
  const packCacheOption = yield* Effect.serviceOption(LocalMirrorPackCache.LocalMirrorPackCache);

  const computeDeltaStream: LocalMirrorWorktreeDelta["Service"]["computeDeltaStream"] = Effect.fn(
    "LocalMirrorWorktreeDelta.computeDeltaStream",
  )(function* (input) {
    const maxBulkFileBytes = input.maxBulkFileBytes ?? LOCAL_MIRROR_DEFAULT_BULK_FILE_BYTES;

    if (input.baseCommitSha !== undefined && !GIT_COMMIT_SHA_PATTERN.test(input.baseCommitSha)) {
      return yield* new LocalMirrorWorktreeDeltaInvalidInputError({
        field: "baseCommitSha",
        reason: "expected 7-40 hex characters",
      });
    }

    if (
      input.targetCommitSha !== undefined &&
      !GIT_COMMIT_SHA_PATTERN.test(input.targetCommitSha)
    ) {
      return yield* new LocalMirrorWorktreeDeltaInvalidInputError({
        field: "targetCommitSha",
        reason: "expected 7-40 hex characters",
      });
    }

    const [authorizedTarget, authorizedBase] = yield* Effect.all(
      [
        fence.authorizeWorkspaceRoot(input.workspaceRoot),
        input.baseWorkspaceRoot !== undefined
          ? fence.authorizeWorkspaceRoot(input.baseWorkspaceRoot)
          : Effect.succeed(null),
      ],
      { concurrency: "unbounded" },
    );

    const records: LocalMirrorWorktreeDeltaRecord[] = [];
    const skippedLargeFiles: LocalMirrorSkippedLargeFile[] = [];
    const dirSet = new Set<string>();

    const collectParentDirs = (relativePath: string) => {
      const idx = relativePath.lastIndexOf("/");

      if (idx > 0) {
        dirSet.add(relativePath.slice(0, idx));
      }
    };

    // Always prefer Strategy 1 (O(changed) git diff + cat-file --batch, <5 ms) when baseCommitSha is
    // provided, falling back to Strategy 2 (full base-vs-target tree scan) only when no git base commit exists.
    if (input.baseCommitSha !== undefined) {
      // Strategy 1: Fast git diff (--raw -z --no-renames --no-abbrev) + single git cat-file --batch.
      const diffArgs =
        input.targetCommitSha !== undefined
          ? [
              "diff",
              "--raw",
              "-z",
              "--no-renames",
              "--no-abbrev",
              input.baseCommitSha,
              input.targetCommitSha,
            ]
          : ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", input.baseCommitSha];

      const [diffBuf, untrackedBuf] = yield* Effect.tryPromise({
        try: () =>
          Promise.all([
            execGitBuffer(authorizedTarget.realWorkspaceRoot, diffArgs),
            input.targetCommitSha === undefined
              ? execGitBuffer(authorizedTarget.realWorkspaceRoot, [
                  "ls-files",
                  "--others",
                  "--exclude-standard",
                  "-z",
                ])
              : Promise.resolve(Buffer.alloc(0)),
          ]),
        catch: (cause) =>
          new LocalMirrorWorktreeDeltaIoError({
            workspaceRoot: input.workspaceRoot,
            operation: "git",
            cause,
          }),
      });

      const gitEntries = parseGitRawDiffZ(diffBuf);
      const batchSpecs: string[] = [];

      for (const entry of gitEntries) {
        if (entry.status === "M") {
          if (entry.oldOid !== ZERO_GIT_OID) batchSpecs.push(entry.oldOid);

          if (input.targetCommitSha !== undefined && entry.newOid !== ZERO_GIT_OID) {
            batchSpecs.push(entry.newOid);
          }
        } else if (entry.status === "A" && input.targetCommitSha !== undefined) {
          if (entry.newOid !== ZERO_GIT_OID) batchSpecs.push(entry.newOid);
        }
      }

      const blobMap = yield* Effect.tryPromise({
        try: () => fetchGitBlobsBatch(authorizedTarget.realWorkspaceRoot, batchSpecs),
        catch: (cause) =>
          new LocalMirrorWorktreeDeltaIoError({
            workspaceRoot: input.workspaceRoot,
            operation: "git",
            cause,
          }),
      });

      const handledPaths = new Set<string>();

      const computedGit = yield* Effect.forEach(
        gitEntries,
        (entry) =>
          Effect.tryPromise({
            try: async (): Promise<LocalMirrorWorktreeDeltaRecord | null> => {
              handledPaths.add(entry.relativePath);

              if (entry.status === "D") {
                return {
                  op: LOCAL_MIRROR_DELTA_OP.DELETE,
                  relativePath: entry.relativePath,
                  sha256: ZERO_SHA256,
                  executable: false,
                  payload: new Uint8Array(0),
                };
              }

              const oldBytes = entry.status === "M" ? blobMap.get(entry.oldOid) : undefined;
              let newBytes: Uint8Array | undefined;
              let executable = isExecutableGitMode(entry.newMode);

              if (input.targetCommitSha !== undefined) {
                newBytes = blobMap.get(entry.newOid);

                if (newBytes !== undefined && newBytes.byteLength > maxBulkFileBytes) {
                  skippedLargeFiles.push({
                    relativePath: entry.relativePath,
                    sizeBytes: newBytes.byteLength,
                    mtimeMs: 0,
                  });

                  return null;
                }
              } else {
                const abs = path.join(
                  authorizedTarget.realWorkspaceRoot,
                  ...entry.relativePath.split("/"),
                );

                const read = await readRegularFileNoFollow(abs, maxBulkFileBytes);

                if (read.kind === "too-large") {
                  skippedLargeFiles.push({
                    relativePath: entry.relativePath,
                    sizeBytes: read.sizeBytes,
                    mtimeMs: read.mtimeMs,
                  });

                  return null;
                }

                if (read.kind !== "ok") return null;

                newBytes = read.bytes;
                executable = read.executable;
              }

              if (newBytes === undefined) return null;

              const newSha = sha256Hex(newBytes);

              if (entry.status === "M" && oldBytes !== undefined) {
                const oldSha = sha256Hex(oldBytes);

                if (oldSha === newSha) {
                  const oldExec = isExecutableGitMode(entry.oldMode);

                  if (oldExec === executable) return null;

                  return {
                    op: LOCAL_MIRROR_DELTA_OP.CHMOD,
                    relativePath: entry.relativePath,
                    sha256: newSha,
                    executable,
                    payload: new Uint8Array(0),
                  };
                }

                return encodeModifiedRecordWithDict({
                  relativePath: entry.relativePath,
                  oldBytes,
                  oldSha256: oldSha,
                  newBytes,
                  newSha256: newSha,
                  executable,
                });
              }

              return encodeAddedOrReplacedRecord({
                relativePath: entry.relativePath,
                bytes: newBytes,
                sha256: newSha,
                executable,
              });
            },
            catch: (cause) =>
              new LocalMirrorWorktreeDeltaIoError({
                workspaceRoot: input.workspaceRoot,
                operation: "compress",
                cause,
              }),
          }),
        { concurrency: DELTA_ENCODE_CONCURRENCY },
      );

      for (const rec of computedGit) {
        if (rec !== null) {
          records.push(rec);
          collectParentDirs(rec.relativePath);
        }
      }

      // When diffing against the live working tree, include newly created untracked files as well.
      if (input.targetCommitSha === undefined) {
        const untrackedPaths = parseGitNulPathList(untrackedBuf).filter(
          (rel) => !handledPaths.has(rel),
        );

        const baseEntryMap = new Map<string, LocalMirrorWorktreeDeltaBaseEntry>();

        if (input.baseEntries !== undefined) {
          for (const be of input.baseEntries) {
            baseEntryMap.set(be.relativePath, be);
          }
        }

        const untrackedRecords = yield* Effect.forEach(
          untrackedPaths,
          (rel) =>
            Effect.tryPromise({
              try: async (): Promise<LocalMirrorWorktreeDeltaRecord | null> => {
                handledPaths.add(rel);
                const abs = path.join(authorizedTarget.realWorkspaceRoot, ...rel.split("/"));
                const read = await readRegularFileNoFollow(abs, maxBulkFileBytes);

                if (read.kind === "too-large") {
                  skippedLargeFiles.push({
                    relativePath: rel,
                    sizeBytes: read.sizeBytes,
                    mtimeMs: read.mtimeMs,
                  });

                  return null;
                }

                if (read.kind !== "ok") return null;

                const sha = sha256Hex(read.bytes);
                const baseEntry = baseEntryMap.get(rel);

                if (baseEntry !== undefined && baseEntry.sha256 === sha) {
                  if (baseEntry.executable === read.executable) return null;

                  return {
                    op: LOCAL_MIRROR_DELTA_OP.CHMOD,
                    relativePath: rel,
                    sha256: sha,
                    executable: read.executable,
                    payload: new Uint8Array(0),
                  };
                }

                return encodeAddedOrReplacedRecord({
                  relativePath: rel,
                  bytes: read.bytes,
                  sha256: sha,
                  executable: read.executable,
                });
              },
              catch: (cause) =>
                new LocalMirrorWorktreeDeltaIoError({
                  workspaceRoot: input.workspaceRoot,
                  operation: "read",
                  cause,
                }),
            }),
          { concurrency: DELTA_ENCODE_CONCURRENCY },
        );

        for (const rec of untrackedRecords) {
          if (rec !== null) {
            records.push(rec);
            collectParentDirs(rec.relativePath);
          }
        }

        // Catch any client baseEntries (e.g. untracked/dotfile entries) removed or modified outside git diff.
        // Skip files tracked at baseCommitSha: git diff --raw already accounted for every change among them.
        if (input.baseEntries !== undefined && input.baseEntries.length > 0) {
          const baseCommitSha = input.baseCommitSha;

          const trackedAtBase = yield* Effect.tryPromise({
            try: async () => {
              const out = await execGitBuffer(authorizedTarget.realWorkspaceRoot, [
                "ls-tree",
                "-r",
                "--name-only",
                "-z",
                baseCommitSha,
              ]);

              return new Set(parseGitNulPathList(out));
            },
            catch: () => new Set<string>(),
          }).pipe(Effect.orElseSucceed(() => new Set<string>()));

          const extraChecks = input.baseEntries.filter(
            (be) =>
              !handledPaths.has(be.relativePath) &&
              !trackedAtBase.has(be.relativePath) &&
              !isExcludedLocalMirrorPath(be.relativePath),
          );

          const extraRecords = yield* Effect.forEach(
            extraChecks,
            (be) =>
              Effect.tryPromise({
                try: async (): Promise<LocalMirrorWorktreeDeltaRecord | null> => {
                  const abs = path.join(
                    authorizedTarget.realWorkspaceRoot,
                    ...be.relativePath.split("/"),
                  );

                  const read = await readRegularFileNoFollow(abs, maxBulkFileBytes);

                  if (read.kind === "skip") {
                    return {
                      op: LOCAL_MIRROR_DELTA_OP.DELETE,
                      relativePath: be.relativePath,
                      sha256: ZERO_SHA256,
                      executable: false,
                      payload: new Uint8Array(0),
                    };
                  }

                  if (read.kind === "too-large") {
                    skippedLargeFiles.push({
                      relativePath: be.relativePath,
                      sizeBytes: read.sizeBytes,
                      mtimeMs: read.mtimeMs,
                    });

                    return null;
                  }

                  const sha = sha256Hex(read.bytes);

                  if (sha === be.sha256) {
                    if (read.executable === be.executable) return null;

                    return {
                      op: LOCAL_MIRROR_DELTA_OP.CHMOD,
                      relativePath: be.relativePath,
                      sha256: sha,
                      executable: read.executable,
                      payload: new Uint8Array(0),
                    };
                  }

                  return encodeAddedOrReplacedRecord({
                    relativePath: be.relativePath,
                    bytes: read.bytes,
                    sha256: sha,
                    executable: read.executable,
                  });
                },
                catch: (cause) =>
                  new LocalMirrorWorktreeDeltaIoError({
                    workspaceRoot: input.workspaceRoot,
                    operation: "read",
                    cause,
                  }),
              }),
            { concurrency: DELTA_ENCODE_CONCURRENCY },
          );

          for (const rec of extraRecords) {
            if (rec !== null) {
              records.push(rec);
              collectParentDirs(rec.relativePath);
            }
          }
        }
      }
    } else if (authorizedBase !== null) {
      // Strategy 2: Live fenced base worktree vs target worktree (supports dotfiles, uncommitted edits, non-git).
      const [baseTree, targetTree] = yield* Effect.tryPromise({
        try: () =>
          Promise.all([
            scanWorkspaceTree(path, authorizedBase.realWorkspaceRoot, maxBulkFileBytes),
            scanWorkspaceTree(path, authorizedTarget.realWorkspaceRoot, maxBulkFileBytes),
          ]),
        catch: (cause) =>
          new LocalMirrorWorktreeDeltaIoError({
            workspaceRoot: input.workspaceRoot,
            operation: "readdir",
            cause,
          }),
      });

      for (const d of targetTree.dirs) dirSet.add(d);

      for (const skipped of targetTree.skippedLargeFiles) skippedLargeFiles.push(skipped);

      const targetEntries = [...targetTree.files.values()];

      const computed = yield* Effect.forEach(
        targetEntries,
        (targetFile) =>
          Effect.tryPromise({
            try: async (): Promise<LocalMirrorWorktreeDeltaRecord | null> => {
              const baseFile = baseTree.files.get(targetFile.relativePath);

              if (baseFile !== undefined && baseFile.sha256 === targetFile.sha256) {
                if (baseFile.executable === targetFile.executable) return null;

                return {
                  op: LOCAL_MIRROR_DELTA_OP.CHMOD,
                  relativePath: targetFile.relativePath,
                  sha256: targetFile.sha256,
                  executable: targetFile.executable,
                  payload: new Uint8Array(0),
                };
              }

              const targetRead = await readRegularFileNoFollow(
                targetFile.absPath,
                maxBulkFileBytes,
              );

              if (targetRead.kind !== "ok") return null;

              const targetSha = sha256Hex(targetRead.bytes);

              if (baseFile !== undefined) {
                const baseRead = await readRegularFileNoFollow(baseFile.absPath, maxBulkFileBytes);

                if (baseRead.kind === "ok") {
                  return encodeModifiedRecordWithDict({
                    relativePath: targetFile.relativePath,
                    oldBytes: baseRead.bytes,
                    oldSha256: sha256Hex(baseRead.bytes),
                    newBytes: targetRead.bytes,
                    newSha256: targetSha,
                    executable: targetRead.executable,
                  });
                }
              }

              return encodeAddedOrReplacedRecord({
                relativePath: targetFile.relativePath,
                bytes: targetRead.bytes,
                sha256: targetSha,
                executable: targetRead.executable,
              });
            },
            catch: (cause) =>
              new LocalMirrorWorktreeDeltaIoError({
                workspaceRoot: input.workspaceRoot,
                operation: "compress",
                cause,
              }),
          }),
        { concurrency: DELTA_ENCODE_CONCURRENCY },
      );

      for (const rec of computed) {
        if (rec !== null) {
          records.push(rec);
          collectParentDirs(rec.relativePath);
        }
      }

      for (const baseRel of baseTree.files.keys()) {
        if (!targetTree.files.has(baseRel)) {
          records.push({
            op: LOCAL_MIRROR_DELTA_OP.DELETE,
            relativePath: baseRel,
            sha256: ZERO_SHA256,
            executable: false,
            payload: new Uint8Array(0),
          });
        }
      }
    } else {
      // Strategy 3: Generic manifest baseEntries diff against live target workspace.
      const baseEntryMap = new Map<string, LocalMirrorWorktreeDeltaBaseEntry>();

      if (input.baseEntries !== undefined) {
        for (const be of input.baseEntries) {
          baseEntryMap.set(be.relativePath, be);
        }
      }

      const targetTree = yield* Effect.tryPromise({
        try: () => scanWorkspaceTree(path, authorizedTarget.realWorkspaceRoot, maxBulkFileBytes),
        catch: (cause) =>
          new LocalMirrorWorktreeDeltaIoError({
            workspaceRoot: input.workspaceRoot,
            operation: "readdir",
            cause,
          }),
      });

      for (const d of targetTree.dirs) dirSet.add(d);

      for (const skipped of targetTree.skippedLargeFiles) skippedLargeFiles.push(skipped);

      const computed = yield* Effect.forEach(
        [...targetTree.files.values()],
        (targetFile) =>
          Effect.tryPromise({
            try: async (): Promise<LocalMirrorWorktreeDeltaRecord | null> => {
              const baseEntry = baseEntryMap.get(targetFile.relativePath);

              if (baseEntry !== undefined && baseEntry.sha256 === targetFile.sha256) {
                if (baseEntry.executable === targetFile.executable) return null;

                return {
                  op: LOCAL_MIRROR_DELTA_OP.CHMOD,
                  relativePath: targetFile.relativePath,
                  sha256: targetFile.sha256,
                  executable: targetFile.executable,
                  payload: new Uint8Array(0),
                };
              }

              const read = await readRegularFileNoFollow(targetFile.absPath, maxBulkFileBytes);

              if (read.kind !== "ok") return null;

              return encodeAddedOrReplacedRecord({
                relativePath: targetFile.relativePath,
                bytes: read.bytes,
                sha256: sha256Hex(read.bytes),
                executable: read.executable,
              });
            },
            catch: (cause) =>
              new LocalMirrorWorktreeDeltaIoError({
                workspaceRoot: input.workspaceRoot,
                operation: "compress",
                cause,
              }),
          }),
        { concurrency: DELTA_ENCODE_CONCURRENCY },
      );

      for (const rec of computed) {
        if (rec !== null) {
          records.push(rec);
          collectParentDirs(rec.relativePath);
        }
      }

      for (const baseRel of baseEntryMap.keys()) {
        if (!targetTree.files.has(baseRel)) {
          records.push({
            op: LOCAL_MIRROR_DELTA_OP.DELETE,
            relativePath: baseRel,
            sha256: ZERO_SHA256,
            executable: false,
            payload: new Uint8Array(0),
          });
        }
      }
    }

    let resolvedTargetCommitSha = input.targetCommitSha;

    if (resolvedTargetCommitSha === undefined) {
      const headBuf = yield* Effect.promise(() =>
        execGitBuffer(authorizedTarget.realWorkspaceRoot, ["rev-parse", "HEAD"]).catch(() => null),
      );

      if (headBuf !== null) {
        const candidate = headBuf.toString("utf8").trim();

        if (GIT_COMMIT_SHA_PATTERN.test(candidate)) {
          resolvedTargetCommitSha = candidate;
        }
      }
    }

    let targetManifestRev: number | undefined;

    if (Option.isSome(packCacheOption)) {
      const stats = yield* packCacheOption.value.getCacheStats(input.workspaceRoot);

      if (stats !== null) {
        targetManifestRev = stats.revision;
      }
    }

    const meta: Types.Mutable<LocalMirrorWorktreeDeltaMeta> = {
      workspaceRoot: input.workspaceRoot,
      deltaCount: records.length,
      skippedLargeFiles,
      dirs: [...dedupeLeafDirectories([...dirSet])],
    };

    if (input.baseWorkspaceRoot !== undefined) {
      meta.baseWorkspaceRoot = input.baseWorkspaceRoot;
    }

    if (input.baseCommitSha !== undefined) {
      meta.baseCommitSha = input.baseCommitSha;
    }

    if (resolvedTargetCommitSha !== undefined) {
      meta.targetCommitSha = resolvedTargetCommitSha;
    }

    if (input.baseManifestRev !== undefined) {
      meta.baseManifestRev = input.baseManifestRev;
    }

    if (targetManifestRev !== undefined) {
      meta.targetManifestRev = targetManifestRev;
    }

    const chunks = buildFramedDeltaChunks(meta, records);

    return {
      deltaCount: records.length,
      stream: Stream.fromIterable(chunks),
    };
  });

  return LocalMirrorWorktreeDelta.of({ computeDeltaStream });
});

export const layer = () => Layer.effect(LocalMirrorWorktreeDelta, make());
