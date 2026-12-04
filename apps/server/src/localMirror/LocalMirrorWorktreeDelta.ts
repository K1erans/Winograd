// @effect-diagnostics nodeBuiltinImport:off -- Runs git diff/cat-file and fenced O_NOFOLLOW reads to stream per-file Zstd dictionary deltas.

import * as C from "@t3tools/contracts";
import * as DD from "@t3tools/shared/localMirrorDictDelta";
import * as Filter from "@t3tools/shared/localMirrorFilter";
import { dedupeLeafDirectories } from "@t3tools/shared/localMirrorPack";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as S from "effect/Schema";
import * as Stream from "effect/Stream";

import * as GitObjects from "./LocalMirrorGitObjects.ts";
import * as PackCache from "./LocalMirrorPackCache.ts";
import * as FilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import * as Scan from "./LocalMirrorWorkspaceScanner.ts";

const OP = DD.LOCAL_MIRROR_DELTA_OP;
const FK = DD.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const ZERO_SHA = "0".repeat(64);
const ZERO_OID = "0".repeat(40);
const BATCH_RECS = 128;
const BATCH_BYTES = 2 * 1024 * 1024;
const CONC = 16;

// Committed blobs are already in memory, so a wide fence fan-out keeps the fs threadpool busy without live reads.
const DIFF_ENTRY_CONC = 64;
const EMPTY_BUF = new Uint8Array(0);
const utf8 = new TextEncoder();
const encMetaJson = S.encodeSync(S.fromJsonString(C.LocalMirrorWorktreeDeltaMetaSchema));

export class LocalMirrorWorktreeDeltaInvalidInputError extends S.TaggedError<LocalMirrorWorktreeDeltaInvalidInputError>()(
  "LocalMirrorWorktreeDeltaInvalidInputError",
  { field: S.Literals(["baseCommitSha", "targetCommitSha"]), reason: S.String },
) {
  override get message() {
    return `Invalid Local Mirror worktree delta '${this.field}': ${this.reason}.`;
  }
}

export class LocalMirrorWorktreeDeltaIoError extends S.TaggedError<LocalMirrorWorktreeDeltaIoError>()(
  "LocalMirrorWorktreeDeltaIoError",
  {
    workspaceRoot: S.String,
    operation: S.Literals(["git", "readdir", "read", "stat", "compress"]),
    cause: S.Defect(),
  },
) {
  override get message() {
    return `Local Mirror worktree delta '${this.operation}' failed for '${this.workspaceRoot}'.`;
  }
}

export type LocalMirrorWorktreeDeltaError =
  | Fence.LocalMirrorFenceError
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
      input: C.LocalMirrorWorktreeDeltaRequest,
    ) => Effect.Effect<LocalMirrorWorktreeDeltaStreamResult, LocalMirrorWorktreeDeltaError>;
  }
>()("wino/localMirror/LocalMirrorWorktreeDelta") {}

const isExec = (m: string) => m === "100755";
const isReg = (m: string) => m === "100644" || m === "100755";
const normRel = (s: string) => s.replace(/\\/g, "/").normalize("NFC");

const ioErr =
  (workspaceRoot: string, operation: LocalMirrorWorktreeDeltaIoError["operation"]) =>
  (cause: unknown) =>
    new LocalMirrorWorktreeDeltaIoError({ workspaceRoot, operation, cause });

const tryIo = <A>(
  w: string,
  op: LocalMirrorWorktreeDeltaIoError["operation"],
  fn: () => Promise<A>,
) => Effect.tryPromise({ try: fn, catch: ioErr(w, op) });

const mkRec = (
  op: DD.LocalMirrorDeltaOp,
  relativePath: string,
  sha256: string,
  executable: boolean,
  payload: Uint8Array = EMPTY_BUF,
  baseSha256?: string,
): DD.LocalMirrorWorktreeDeltaRecord => ({
  op,
  relativePath,
  sha256,
  executable,
  payload,
  ...(baseSha256 ? { baseSha256 } : undefined),
});

const delRec = (p: string) => mkRec(OP.DELETE, p, ZERO_SHA, false);
const chmodRec = (p: string, sha: string, exec: boolean) => mkRec(OP.CHMOD, p, sha, exec);

const gitTimeout = <A>(
  w: string,
  label: string,
  eff: Effect.Effect<A, LocalMirrorWorktreeDeltaIoError>,
) =>
  eff.pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(GitObjects.GIT_TIMEOUT_MS),
      orElse: () => Effect.fail(ioErr(w, "git")(new Error(`git ${label} timed out`))),
    }),
  );

const runGit = (cwd: string, args: readonly string[], w: string, input?: string) =>
  gitTimeout(
    w,
    args[0] ?? "",
    Effect.callback<Buffer, LocalMirrorWorktreeDeltaIoError>((resume) => {
      const { child, errMsg } = GitObjects.spawnGit(cwd, args);
      const out: Buffer[] = [];
      let [total, done] = [0, false];

      const finish = (e: Effect.Effect<Buffer, LocalMirrorWorktreeDeltaIoError>) => {
        if (!done) {
          done = true;
          resume(e);
        }
      };

      const fail = (c: Error) => finish(Effect.fail(ioErr(w, "git")(c)));
      child.stdout.on("data", (c: Buffer) => {
        if ((total += c.byteLength) > GitObjects.GIT_MAX_BUF) {
          child.kill("SIGKILL");

          return fail(new Error("git output exceeded buffer"));
        }

        out.push(c);
      });
      child.on("error", fail);
      child.on("close", (code) =>
        code === 0
          ? finish(Effect.succeed(Buffer.concat(out)))
          : fail(new Error(`git ${args[0] ?? ""} exited ${String(code)}: ${errMsg()}`)),
      );

      if (input !== undefined) child.stdin.write(input);
      child.stdin.end();

      return Effect.sync(() => {
        if (!done) {
          done = true;
          child.kill("SIGTERM");
        }
      });
    }),
  );

const splitDiffZ = (buf: Buffer) => {
  const parts = buf.toString("utf8").split("\0");
  const out: GitObjects.RawDiffEntry[] = [];

  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [oldMode, newMode, oldOid, newOid, st] = parts[i]!.slice(1).split(" ");

    if (parts[i]!.startsWith(":") && st && oldMode && newMode && oldOid && newOid)
      out.push([oldMode, newMode, oldOid, newOid, st, parts[i + 1]!]);
  }

  return out;
};

function classifyDiff(
  raw: readonly GitObjects.RawDiffEntry[],
  filter: C.LocalMirrorFilterOverrides,
) {
  const out: Array<{
    oldMode: string;
    newMode: string;
    oldOid: string;
    newOid: string;
    status: "A" | "M" | "D";
    relativePath: string;
  }> = [];

  for (const [oldMode, newMode, oldOid, newOid, st, path] of raw) {
    const rel = normRel(path);

    if (!rel || Filter.isExcludedLocalMirrorPath(rel, filter)) continue;
    const ch = st[0];

    // Handle type change `T` (regular <-> symlink, Audit 2 M9).
    const status =
      (ch === "A" || (ch === "T" && !isReg(oldMode))) && isReg(newMode)
        ? "A"
        : (ch === "D" || (ch === "T" && !isReg(newMode))) && isReg(oldMode)
          ? "D"
          : ch === "M" && isReg(newMode)
            ? "M"
            : null;

    if (status) out.push({ oldMode, newMode, oldOid, newOid, status, relativePath: rel });
  }

  return out;
}

const parseNulPaths = (buf: Buffer, filter: C.LocalMirrorFilterOverrides) =>
  buf
    .toString("utf8")
    .split("\0")
    .map(normRel)
    .filter((r) => Boolean(r) && !Filter.isExcludedLocalMirrorPath(r, filter));

async function encodeFull(rel: string, bytes: Uint8Array, sha: string, exec: boolean) {
  if (!bytes.byteLength || Filter.isPrecompressedLocalMirrorPath(rel))
    return mkRec(OP.FULL_RAW, rel, sha, exec, bytes);
  const z = await DD.compressZstd(bytes, { level: 3 });

  return z.byteLength < bytes.byteLength
    ? mkRec(OP.FULL_ZSTD, rel, sha, exec, z)
    : mkRec(OP.FULL_RAW, rel, sha, exec, bytes);
}

async function encodeMod(
  rel: string,
  oldB: Uint8Array,
  oldExec: boolean,
  newB: Uint8Array,
  newSha: string,
  exec: boolean,
) {
  const oldSha = Scan.sha256Hex(oldB);

  if (oldSha === newSha) return oldExec === exec ? null : chmodRec(rel, newSha, exec);

  if (!newB.byteLength) return mkRec(OP.FULL_RAW, rel, newSha, exec, newB);
  const d = await DD.compressZstdWithDictionary(newB, oldB, { level: 3 });

  return d.byteLength < newB.byteLength
    ? mkRec(OP.DICT_DELTA_ZSTD, rel, newSha, exec, d, oldSha)
    : encodeFull(rel, newB, newSha, exec);
}

async function encodeVsBase(
  rel: string,
  bytes: Uint8Array,
  exec: boolean,
  base?: { readonly sha256: string; readonly executable: boolean },
) {
  const sha = Scan.sha256Hex(bytes);

  return base?.sha256 === sha
    ? base.executable === exec
      ? null
      : chmodRec(rel, sha, exec)
    : encodeFull(rel, bytes, sha, exec);
}

function frameRecords(
  meta: C.LocalMirrorWorktreeDeltaMeta,
  records: readonly DD.LocalMirrorWorktreeDeltaRecord[],
) {
  const chunks = [
    DD.encodeWorktreeDeltaFrame(FK.META, utf8.encode(encMetaJson(meta)), { compress: true }),
  ];

  let batch: DD.LocalMirrorWorktreeDeltaRecord[] = [];
  let bytes = 0;

  const flush = () => {
    if (!batch.length) return;
    chunks.push(DD.encodeWorktreeDeltaFrame(FK.RECORDS, DD.encodeWorktreeDeltaRecords(batch)));
    batch = [];
    bytes = 0;
  };

  for (const r of records) {
    const est = r.payload.byteLength + r.relativePath.length + 72;

    if (batch.length >= BATCH_RECS || (batch.length && bytes + est > BATCH_BYTES)) flush();
    batch.push(r);
    bytes += est;
  }

  flush();
  chunks.push(DD.encodeWorktreeDeltaFrame(FK.DONE, EMPTY_BUF));

  return chunks;
}

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const gitObjects = yield* GitObjects.LocalMirrorGitObjects;
  const packCacheOpt = yield* Effect.serviceOption(PackCache.LocalMirrorPackCache);
  const filterOpt = yield* Effect.serviceOption(FilterResolver.LocalMirrorProjectFilterResolver);

  const scanHashed = Effect.fnUntraced(function* (
    w: string,
    realRoot: string,
    limit: number,
    filter: C.LocalMirrorFilterOverrides,
  ) {
    const s = yield* Scan.scanFencedWorkspace({
      path,
      fence,
      realWorkspaceRoot: realRoot,
      filter,
      maxBulkFileBytes: limit,
      includeSymlinks: false,
    }).pipe(Effect.mapError(ioErr(w, "readdir")));

    const files = new Map<
      string,
      {
        readonly relativePath: string;
        readonly absPath: string;
        readonly executable: boolean;
        readonly sha256: string;
      }
    >();

    const skipped = [...s.skippedLargeFiles];
    yield* tryIo(w, "read", () =>
      Scan.runWithConcurrency(s.files, CONC, async (f) => {
        const r = await Scan.readRegularFileNoFollow(f.absolutePath, limit);

        if (r.kind === "too-large")
          skipped.push({
            relativePath: f.relativePath,
            sizeBytes: r.sizeBytes,
            mtimeMs: r.mtimeMs,
          });
        else if (r.kind === "ok")
          files.set(f.relativePath, {
            relativePath: f.relativePath,
            absPath: f.absolutePath,
            executable: r.executable,
            sha256: Scan.sha256Hex(r.bytes),
          });
      }),
    );

    return { files, dirs: s.dirs.map((d) => d.relativePath), skipped };
  });

  const computeDeltaStream: LocalMirrorWorktreeDelta["Service"]["computeDeltaStream"] = Effect.fn(
    "LocalMirrorWorktreeDelta.computeDeltaStream",
  )(function* (input) {
    const w = input.workspaceRoot;
    const limit = Filter.clampLocalMirrorBulkFileBytes(input.maxBulkFileBytes);

    for (const field of ["baseCommitSha", "targetCommitSha"] as const)
      if (input[field] && !SHA_RE.test(input[field]!))
        return yield* new LocalMirrorWorktreeDeltaInvalidInputError({
          field,
          reason: "expected 7-40 hex characters",
        });

    const [authTarget, authBase, filter] = yield* Effect.all(
      [
        fence.authorizeWorkspaceRoot(w),
        input.baseWorkspaceRoot
          ? fence.authorizeWorkspaceRoot(input.baseWorkspaceRoot)
          : Effect.succeed(null),
        FilterResolver.resolveOptionalFilter(filterOpt, w),
      ],
      { concurrency: "unbounded" },
    );

    const records: DD.LocalMirrorWorktreeDeltaRecord[] = [];
    const skipped: C.LocalMirrorSkippedLargeFile[] = [];
    const dirSet = new Set<string>();
    const real = authTarget.realWorkspaceRoot;
    const absOf = (rel: string) => path.join(real, ...rel.split("/"));
    const git = (args: readonly string[]) => runGit(real, args, w);

    const push = (recs: readonly (DD.LocalMirrorWorktreeDeltaRecord | null)[]) => {
      for (const r of recs) {
        if (!r) continue;
        records.push(r);
        const i = r.relativePath.lastIndexOf("/");

        if (i > 0) dirSet.add(r.relativePath.slice(0, i));
      }
    };

    const readLive = async (abs: string, rel: string) => {
      const r = await Scan.readRegularFileNoFollow(abs, limit);

      if (r.kind === "too-large") {
        skipped.push({ relativePath: rel, sizeBytes: r.sizeBytes, mtimeMs: r.mtimeMs });

        return null;
      }

      return r.kind === "ok" ? r : null;
    };

    if (input.baseCommitSha) {
      const baseSha = input.baseCommitSha;
      const target = input.targetCommitSha;
      const store = yield* gitObjects.store(real);
      const empty = Effect.succeed(Buffer.alloc(0));

      const [rawDiff, untrackedBuf, ignoredBuf] = yield* Effect.all(
        [
          target
            ? tryIo(w, "git", () => store.diffCommits(baseSha, target))
            : git([..."diff --raw -z --no-renames --no-abbrev".split(" "), baseSha]).pipe(
                Effect.map(splitDiffZ),
              ),
          target ? empty : git(["ls-files", "--others", "--exclude-standard", "-z"]),
          // Include gitignored files allowed by mirror filter (e.g. `.env`, Audit 2 H7).
          target ? empty : git(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]),
        ],
        { concurrency: "unbounded" },
      );

      const parsedDiff = classifyDiff(rawDiff, filter);

      const specs = parsedDiff.flatMap((e) => [
        ...(e.status === "M" && e.oldOid !== ZERO_OID ? [e.oldOid] : []),
        ...(target && e.status !== "D" && e.newOid !== ZERO_OID ? [e.newOid] : []),
      ]);

      // Encode each entry once its own fence check passes, while the blobs stream in.
      const fetched = GitObjects.fetchBoundedBlobs(store, specs, limit);
      fetched.catch(() => undefined);
      const handled = new Set<string>();
      push(
        yield* Effect.forEach(
          parsedDiff,
          (e) =>
            Effect.flatMap(fence.isServerInternalPath(absOf(e.relativePath)), (internal) =>
              internal
                ? Effect.succeed(null)
                : Effect.flatMap(
                    tryIo(w, "git", () => fetched),
                    ({ blobs, oversized }) =>
                      tryIo(w, "compress", async () => {
                        handled.add(e.relativePath);

                        if (e.status === "D") return delRec(e.relativePath);
                        const oldB = e.status === "M" ? blobs.get(e.oldOid) : undefined;
                        let newB: Uint8Array | undefined;
                        let exec = isExec(e.newMode);

                        if (input.targetCommitSha) {
                          const over = oversized.get(e.newOid);

                          if (over !== undefined) {
                            skipped.push({
                              relativePath: e.relativePath,
                              sizeBytes: over,
                              mtimeMs: 0,
                            });

                            return null;
                          }

                          newB = blobs.get(e.newOid);
                        } else {
                          const live = await readLive(absOf(e.relativePath), e.relativePath);

                          if (!live) return null;
                          newB = live.bytes;
                          exec = live.executable;
                        }

                        if (!newB) return null;
                        const newSha = Scan.sha256Hex(newB);

                        return e.status === "M" && oldB
                          ? encodeMod(e.relativePath, oldB, isExec(e.oldMode), newB, newSha, exec)
                          : encodeFull(e.relativePath, newB, newSha, exec);
                      }),
                  ),
            ),
          { concurrency: target ? DIFF_ENTRY_CONC : CONC },
        ),
      );

      if (!input.targetCommitSha) {
        const safeUntracked: string[] = [];

        for (const rel of new Set([
          ...parseNulPaths(untrackedBuf, filter),
          ...parseNulPaths(ignoredBuf, filter),
        ]))
          if (!handled.has(rel) && !(yield* fence.isServerInternalPath(absOf(rel))))
            safeUntracked.push(rel);
        const baseMap = new Map((input.baseEntries ?? []).map((b) => [b.relativePath, b]));
        push(
          yield* Effect.forEach(
            safeUntracked,
            (rel) =>
              tryIo(w, "read", async () => {
                handled.add(rel);
                const live = await readLive(absOf(rel), rel);

                return live
                  ? encodeVsBase(rel, live.bytes, live.executable, baseMap.get(rel))
                  : null;
              }),
            { concurrency: CONC },
          ),
        );

        if (input.baseEntries?.length) {
          const tracked = yield* git([
            "ls-tree",
            "-r",
            "--name-only",
            "-z",
            input.baseCommitSha,
          ]).pipe(
            Effect.map((out) => new Set(parseNulPaths(out, filter))),
            Effect.orElseSucceed(() => new Set<string>()),
          );

          const extra = input.baseEntries.filter(
            (b) =>
              !handled.has(b.relativePath) &&
              !tracked.has(b.relativePath) &&
              !Filter.isExcludedLocalMirrorPath(b.relativePath, filter),
          );

          // Fence every untrusted baseEntry via fence.openFile (Audit 2 M6).
          push(
            yield* Effect.forEach(
              extra,
              (be) =>
                Scan.readFencedFileBounded(fence, w, be.relativePath, limit, ioErr(w, "read")).pipe(
                  Effect.flatMap((r) => {
                    if (r.kind === "not-found") return Effect.succeed(delRec(be.relativePath));

                    if (r.kind === "too-large") {
                      skipped.push({
                        relativePath: be.relativePath,
                        sizeBytes: r.sizeBytes,
                        mtimeMs: r.mtimeMs,
                      });

                      return Effect.succeed(null);
                    }

                    return r.kind === "ok"
                      ? tryIo(w, "compress", () =>
                          encodeVsBase(be.relativePath, r.bytes, r.executable, be),
                        )
                      : Effect.succeed(null);
                  }),
                ),
              { concurrency: CONC },
            ),
          );
        }
      }
    } else {
      const [baseTree, targetTree] = yield* Effect.all(
        [
          authBase
            ? scanHashed(input.baseWorkspaceRoot!, authBase.realWorkspaceRoot, limit, filter)
            : Effect.succeed(null),
          scanHashed(w, real, limit, filter),
        ],
        { concurrency: "unbounded" },
      );

      for (const d of targetTree.dirs) dirSet.add(d);
      skipped.push(...targetTree.skipped);

      const baseMap = new Map<
        string,
        { readonly sha256: string; readonly executable: boolean; readonly absPath?: string }
      >(
        baseTree
          ? [...baseTree.files.entries()]
          : (input.baseEntries ?? []).map((b) => [b.relativePath, b]),
      );

      push(
        yield* Effect.forEach(
          [...targetTree.files.values()],
          (tf) =>
            tryIo(w, "compress", async () => {
              const base = baseMap.get(tf.relativePath);

              if (base?.sha256 === tf.sha256)
                return base.executable === tf.executable
                  ? null
                  : chmodRec(tf.relativePath, tf.sha256, tf.executable);
              const tr = await Scan.readRegularFileNoFollow(tf.absPath, limit);

              if (tr.kind !== "ok") return null;
              const tSha = Scan.sha256Hex(tr.bytes);

              if (base?.absPath) {
                const br = await Scan.readRegularFileNoFollow(base.absPath, limit);

                if (br.kind === "ok")
                  return encodeMod(
                    tf.relativePath,
                    br.bytes,
                    base.executable,
                    tr.bytes,
                    tSha,
                    tr.executable,
                  );
              }

              return encodeFull(tf.relativePath, tr.bytes, tSha, tr.executable);
            }),
          { concurrency: CONC },
        ),
      );

      for (const rel of baseMap.keys()) if (!targetTree.files.has(rel)) records.push(delRec(rel));
    }

    let targetCommitSha = input.targetCommitSha;

    if (!targetCommitSha) {
      const head = (yield* git(["rev-parse", "HEAD"]).pipe(Effect.orElseSucceed(() => null)))
        ?.toString("utf8")
        .trim();

      if (head && SHA_RE.test(head)) targetCommitSha = head;
    }

    const targetManifestRev = Option.isSome(packCacheOpt)
      ? (yield* packCacheOpt.value.getCacheStats(w))?.revision
      : undefined;

    const meta: C.LocalMirrorWorktreeDeltaMeta = {
      workspaceRoot: w,
      deltaCount: records.length,
      skippedLargeFiles: skipped,
      dirs: [...dedupeLeafDirectories([...dirSet])],
      appliedFilter: filter,
      ...(input.baseWorkspaceRoot !== undefined && { baseWorkspaceRoot: input.baseWorkspaceRoot }),
      ...(input.baseCommitSha !== undefined && { baseCommitSha: input.baseCommitSha }),
      ...(targetCommitSha !== undefined && { targetCommitSha }),
      ...(input.baseManifestRev !== undefined && { baseManifestRev: input.baseManifestRev }),
      ...(targetManifestRev !== undefined && { targetManifestRev }),
    };

    return { deltaCount: records.length, stream: Stream.fromIterable(frameRecords(meta, records)) };
  });

  return LocalMirrorWorktreeDelta.of({ computeDeltaStream });
});

export const layer = Layer.effect(LocalMirrorWorktreeDelta, make);
