// @effect-diagnostics nodeBuiltinImport:off -- Runs git diff/cat-file and fenced O_NOFOLLOW reads to stream per-file Zstd dictionary deltas.
import * as NodeChildProcess from "node:child_process";

import * as C from "@t3tools/contracts";
import {
  compressZstd,
  compressZstdWithDictionary,
  encodeWorktreeDeltaFrame,
  encodeWorktreeDeltaRecords,
  LOCAL_MIRROR_DELTA_OP as OP,
  LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND as FK,
  type LocalMirrorWorktreeDeltaRecord,
} from "@t3tools/shared/localMirrorDictDelta";
import {
  clampLocalMirrorBulkFileBytes,
  isExcludedLocalMirrorPath,
  isPrecompressedLocalMirrorPath,
} from "@t3tools/shared/localMirrorFilter";
import { hasExecutableBit } from "@t3tools/shared/localMirrorFsTranslation";
import { dedupeLeafDirectories } from "@t3tools/shared/localMirrorPack";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as PackCache from "./LocalMirrorPackCache.ts";
import * as FilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import {
  batchByBytes,
  readHandleAllBytes,
  readRegularFileNoFollow,
  runWithConcurrency,
  scanFencedWorkspace,
  sha256Hex,
} from "./LocalMirrorWorkspaceScanner.ts";

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const ZERO_SHA = "0".repeat(64);
const ZERO_OID = "0".repeat(40);
const GIT_MAX_BUF = 64 * 1024 * 1024;
const GIT_BATCH_BYTES = 32 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const BATCH_RECS = 128;
const BATCH_BYTES = 2 * 1024 * 1024;
const CONC = 16;
const utf8 = new TextEncoder();
const encMetaJson = Schema.encodeSync(Schema.fromJsonString(C.LocalMirrorWorktreeDeltaMetaSchema));

export class LocalMirrorWorktreeDeltaInvalidInputError extends Schema.TaggedError<LocalMirrorWorktreeDeltaInvalidInputError>()(
  "LocalMirrorWorktreeDeltaInvalidInputError",
  { field: Schema.Literals(["baseCommitSha", "targetCommitSha"]), reason: Schema.String },
) {
  override get message() {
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

interface GitDiffEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldOid: string;
  readonly newOid: string;
  readonly status: "A" | "M" | "D";
  readonly relativePath: string;
}

const isExec = (m: string) => m === "100755";
const isReg = (m: string) => m === "100644" || m === "100755";

const ioErr = (w: string, op: LocalMirrorWorktreeDeltaIoError["operation"]) => (cause: unknown) =>
  new LocalMirrorWorktreeDeltaIoError({ workspaceRoot: w, operation: op, cause });

const tryIo = <A>(
  w: string,
  op: LocalMirrorWorktreeDeltaIoError["operation"],
  fn: () => Promise<A>,
) => Effect.tryPromise({ try: fn, catch: ioErr(w, op) });

const delRec = (relativePath: string): LocalMirrorWorktreeDeltaRecord => ({
  op: OP.DELETE,
  relativePath,
  sha256: ZERO_SHA,
  executable: false,
  payload: new Uint8Array(0),
});

const chmodRec = (
  relativePath: string,
  sha256: string,
  executable: boolean,
): LocalMirrorWorktreeDeltaRecord => ({
  op: OP.CHMOD,
  relativePath,
  sha256,
  executable,
  payload: new Uint8Array(0),
});

function runGit(cwd: string, args: readonly string[], w: string, input?: string) {
  return Effect.callback<Buffer, LocalMirrorWorktreeDeltaIoError>((resume) => {
    const child = NodeChildProcess.spawn("git", ["--no-optional-locks", ...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let total = 0;
    let done = false;

    const finish = (e: Effect.Effect<Buffer, LocalMirrorWorktreeDeltaIoError>) => {
      if (!done) {
        done = true;
        resume(e);
      }
    };

    const fail = (c: Error) => finish(Effect.fail(ioErr(w, "git")(c)));
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (c: Buffer) => {
      if ((total += c.byteLength) > GIT_MAX_BUF) {
        child.kill("SIGKILL");

        return fail(new Error("git output exceeded buffer"));
      }

      out.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      if (err.length < 16) err.push(c);
    });
    child.on("error", fail);
    child.on("close", (code) =>
      code === 0
        ? finish(Effect.succeed(Buffer.concat(out)))
        : fail(
            new Error(
              `git ${args[0] ?? ""} exited ${String(code)}: ${Buffer.concat(err).toString("utf8").trim()}`,
            ),
          ),
    );

    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();

    return Effect.sync(() => {
      if (!done) {
        done = true;
        child.kill("SIGTERM");
      }
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(GIT_TIMEOUT_MS),
      orElse: () => Effect.fail(ioErr(w, "git")(new Error(`git ${args[0] ?? ""} timed out`))),
    }),
  );
}

function parseDiffZ(buf: Buffer, filter: C.LocalMirrorFilterOverrides): readonly GitDiffEntry[] {
  const out: GitDiffEntry[] = [];

  for (let off = 0; off < buf.byteLength;) {
    const n1 = buf.indexOf(0, off);
    const n2 = n1 === -1 ? -1 : buf.indexOf(0, n1 + 1);

    if (n1 === -1 || n2 === -1) break;
    const meta = buf.subarray(off, n1).toString("utf8");

    const rel = buf
      .subarray(n1 + 1, n2)
      .toString("utf8")
      .replace(/\\/g, "/")
      .normalize("NFC");

    off = n2 + 1;

    if (!meta.startsWith(":") || !rel || isExcludedLocalMirrorPath(rel, filter)) continue;
    const [oldMode, newMode, oldOid, newOid, st] = meta.slice(1).split(" ");

    if (!st || !oldMode || !newMode || !oldOid || !newOid) continue;
    const ch = st[0];

    // Handle type change `T` (regular <-> symlink, Audit 2 M9).
    const status =
      ch === "A" && isReg(newMode)
        ? "A"
        : ch === "D" && isReg(oldMode)
          ? "D"
          : ch === "M" && isReg(newMode)
            ? "M"
            : ch === "T" && isReg(oldMode) && !isReg(newMode)
              ? "D"
              : ch === "T" && !isReg(oldMode) && isReg(newMode)
                ? "A"
                : null;

    if (status) out.push({ oldMode, newMode, oldOid, newOid, status, relativePath: rel });
  }

  return out;
}

function parseNulPaths(buf: Buffer, filter: C.LocalMirrorFilterOverrides) {
  const out: string[] = [];

  for (let off = 0; off < buf.byteLength;) {
    const nul = buf.indexOf(0, off);
    const end = nul === -1 ? buf.byteLength : nul;

    if (end > off) {
      const rel = buf.subarray(off, end).toString("utf8").replace(/\\/g, "/").normalize("NFC");

      if (rel && !isExcludedLocalMirrorPath(rel, filter)) out.push(rel);
    }

    if (nul === -1) break;
    off = nul + 1;
  }

  return out;
}

const openCatFileBatch = (cwd: string, w: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(
        "git",
        ["--no-optional-locks", "cat-file", "--batch-command", "--buffer"],
        { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );

      let buf: Buffer = Buffer.alloc(0);
      const err: Buffer[] = [];
      let closed = false;
      let exitCode: number | null = null;
      let procErr: Error | null = null;
      let wake: (() => void) | null = null;

      const notify = () => {
        const fn = wake;
        wake = null;
        fn?.();
      };

      child.stdin.on("error", () => undefined);
      child.stdout.on("data", (c: Buffer) => {
        buf = buf.byteLength ? Buffer.concat([buf, c]) : c;
        notify();
      });
      child.stderr.on("data", (c: Buffer) => {
        if (err.length < 16) err.push(c);
      });
      child.on("error", (e) => {
        procErr = e;
        closed = true;
        notify();
      });
      child.on("close", (code) => {
        exitCode = code;
        closed = true;
        notify();
      });

      const waitMore = () =>
        new Promise<void>((res, rej) => {
          if (procErr) return rej(procErr);

          if (closed)
            return rej(new Error(`git cat-file exited unexpectedly (${String(exitCode)})`));
          wake = res;
        });

      const readLine = async () => {
        while (true) {
          const nl = buf.indexOf(10);

          if (nl !== -1) {
            const line = buf.subarray(0, nl).toString("utf8");
            buf = buf.subarray(nl + 1);

            return line;
          }

          await waitMore();
        }
      };

      const readBytes = async (n: number) => {
        while (buf.byteLength < n) await waitMore();
        const out = new Uint8Array(buf.subarray(0, n));
        buf = buf.subarray(n);

        return out;
      };

      return {
        child,
        close: () => {
          if (!closed) {
            child.stdin.end();
            child.kill("SIGTERM");
          }
        },
        fetchBounded: (specs: readonly string[], maxBytes: number) =>
          tryIo(w, "git", async () => {
            const blobs = new Map<string, Uint8Array>();
            const oversized = new Map<string, number>();
            const uniq = [...new Set(specs)];

            if (!uniq.length) {
              child.stdin.end();

              return { blobs, oversized };
            }

            // Probe sizes first with `info` so oversized blobs never enter RAM (M8).
            child.stdin.write(`${uniq.map((s) => `info ${s}`).join("\n")}\nflush\n`);
            const eligible: Array<{ readonly spec: string; readonly size: number }> = [];

            for (const spec of uniq) {
              const line = (await readLine()).trim();

              if (!line || line.endsWith(" missing")) continue;
              const size = Number(line.split(" ")[2]);

              if (!Number.isSafeInteger(size) || size < 0)
                throw new Error(`Malformed cat-file info '${line}'`);

              if (size > maxBytes) oversized.set(spec, size);
              else eligible.push({ spec, size });
            }

            for (const batch of batchByBytes(eligible, GIT_BATCH_BYTES, (x) => x.size)) {
              child.stdin.write(`${batch.map((x) => `contents ${x.spec}`).join("\n")}\nflush\n`);

              for (const { spec } of batch) {
                const hdr = await readLine();

                if (hdr.endsWith(" missing")) continue;
                const size = Number(hdr.split(" ")[2]);

                if (!Number.isSafeInteger(size) || size < 0 || size > GIT_MAX_BUF)
                  throw new Error(`Malformed cat-file '${hdr}'`);
                blobs.set(spec, await readBytes(size));
                await readBytes(1);
              }
            }

            child.stdin.end();

            while (!closed) await new Promise<void>((r) => (wake = r));

            if (procErr) throw procErr;

            if (exitCode !== 0)
              throw new Error(
                `git cat-file exited ${String(exitCode)}: ${Buffer.concat(err).toString("utf8").trim()}`,
              );

            return { blobs, oversized };
          }).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(GIT_TIMEOUT_MS),
              orElse: () => Effect.fail(ioErr(w, "git")(new Error("git cat-file timed out"))),
            }),
          ),
      };
    }),
    (s) => Effect.sync(() => s.close()),
  );

async function encodeFull(
  rel: string,
  bytes: Uint8Array,
  sha: string,
  exec: boolean,
): Promise<LocalMirrorWorktreeDeltaRecord> {
  if (!bytes.byteLength || isPrecompressedLocalMirrorPath(rel))
    return { op: OP.FULL_RAW, relativePath: rel, sha256: sha, executable: exec, payload: bytes };
  const z = await compressZstd(bytes, { level: 3 });

  return z.byteLength < bytes.byteLength
    ? { op: OP.FULL_ZSTD, relativePath: rel, sha256: sha, executable: exec, payload: z }
    : { op: OP.FULL_RAW, relativePath: rel, sha256: sha, executable: exec, payload: bytes };
}

async function encodeMod(
  rel: string,
  oldB: Uint8Array,
  oldSha: string,
  newB: Uint8Array,
  newSha: string,
  exec: boolean,
): Promise<LocalMirrorWorktreeDeltaRecord> {
  if (!newB.byteLength)
    return { op: OP.FULL_RAW, relativePath: rel, sha256: newSha, executable: exec, payload: newB };
  const d = await compressZstdWithDictionary(newB, oldB, { level: 3 });

  return d.byteLength < newB.byteLength
    ? {
        op: OP.DICT_DELTA_ZSTD,
        relativePath: rel,
        sha256: newSha,
        baseSha256: oldSha,
        executable: exec,
        payload: d,
      }
    : encodeFull(rel, newB, newSha, exec);
}

async function encodeVsBase(
  rel: string,
  bytes: Uint8Array,
  exec: boolean,
  base?: { readonly sha256: string; readonly executable: boolean },
) {
  const sha = sha256Hex(bytes);

  return base && base.sha256 === sha
    ? base.executable === exec
      ? null
      : chmodRec(rel, sha, exec)
    : encodeFull(rel, bytes, sha, exec);
}

function frameRecords(
  meta: C.LocalMirrorWorktreeDeltaMeta,
  records: readonly LocalMirrorWorktreeDeltaRecord[],
) {
  const chunks = [
    encodeWorktreeDeltaFrame(FK.META, utf8.encode(encMetaJson(meta)), { compress: true }),
  ];

  let batch: LocalMirrorWorktreeDeltaRecord[] = [];
  let bytes = 0;

  const flush = () => {
    if (!batch.length) return;
    chunks.push(encodeWorktreeDeltaFrame(FK.RECORDS, encodeWorktreeDeltaRecords(batch)));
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
  chunks.push(encodeWorktreeDeltaFrame(FK.DONE, new Uint8Array(0)));

  return chunks;
}

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const packCacheOpt = yield* Effect.serviceOption(PackCache.LocalMirrorPackCache);
  const filterOpt = yield* Effect.serviceOption(FilterResolver.LocalMirrorProjectFilterResolver);

  const scanHashed = Effect.fnUntraced(function* (
    w: string,
    realRoot: string,
    limit: number,
    filter: C.LocalMirrorFilterOverrides,
  ) {
    const s = yield* scanFencedWorkspace({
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
      runWithConcurrency(s.files, CONC, async (f) => {
        const r = await readRegularFileNoFollow(f.absolutePath, limit);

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
            sha256: sha256Hex(r.bytes),
          });
      }),
    );

    return { files, dirs: s.dirs.map((d) => d.relativePath), skipped };
  });

  const computeDeltaStream: LocalMirrorWorktreeDelta["Service"]["computeDeltaStream"] = Effect.fn(
    "LocalMirrorWorktreeDelta.computeDeltaStream",
  )(function* (input) {
    const w = input.workspaceRoot;
    const limit = clampLocalMirrorBulkFileBytes(input.maxBulkFileBytes);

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
        Option.isSome(filterOpt)
          ? filterOpt.value.resolveForWorkspace(w)
          : Effect.succeed(C.DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES),
      ],
      { concurrency: "unbounded" },
    );

    const records: LocalMirrorWorktreeDeltaRecord[] = [];
    const skipped: C.LocalMirrorSkippedLargeFile[] = [];
    const dirSet = new Set<string>();

    const push = (recs: readonly (LocalMirrorWorktreeDeltaRecord | null)[]) => {
      for (const r of recs) {
        if (!r) continue;
        records.push(r);
        const i = r.relativePath.lastIndexOf("/");

        if (i > 0) dirSet.add(r.relativePath.slice(0, i));
      }
    };

    const readLive = async (abs: string, rel: string) => {
      const r = await readRegularFileNoFollow(abs, limit);

      if (r.kind === "too-large") {
        skipped.push({ relativePath: rel, sizeBytes: r.sizeBytes, mtimeMs: r.mtimeMs });

        return null;
      }

      return r.kind === "ok" ? r : null;
    };

    if (input.baseCommitSha) {
      const real = authTarget.realWorkspaceRoot;

      const diffArgs = input.targetCommitSha
        ? [
            "diff-tree",
            "-r",
            "--raw",
            "-z",
            "--no-renames",
            "--no-abbrev",
            input.baseCommitSha,
            input.targetCommitSha,
          ]
        : ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", input.baseCommitSha];

      const empty = Effect.succeed(Buffer.alloc(0));

      // Pre-spawn cat-file alongside diff-tree so git startup overlaps and --batch-command avoids a 3rd spawn.
      const { gitEntries, blobs, oversized, untrackedBuf, ignoredBuf } = yield* Effect.scoped(
        Effect.gen(function* () {
          const catFile = yield* openCatFileBatch(real, w);

          const [diffBuf, untrackedBuf, ignoredBuf] = yield* Effect.all(
            [
              runGit(real, diffArgs, w),
              input.targetCommitSha
                ? empty
                : runGit(real, ["ls-files", "--others", "--exclude-standard", "-z"], w),
              // Include gitignored files allowed by mirror filter (e.g. `.env`, Audit 2 H7).
              input.targetCommitSha
                ? empty
                : runGit(
                    real,
                    ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
                    w,
                  ),
            ],
            { concurrency: "unbounded" },
          );

          const parsedDiff = parseDiffZ(diffBuf, filter);

          const specs = parsedDiff.flatMap((e) => [
            ...(e.status === "M" && e.oldOid !== ZERO_OID ? [e.oldOid] : []),
            ...(input.targetCommitSha && e.status !== "D" && e.newOid !== ZERO_OID
              ? [e.newOid]
              : []),
          ]);

          const [internalFlags, { blobs, oversized }] = yield* Effect.all(
            [
              Effect.forEach(
                parsedDiff,
                (e) => fence.isServerInternalPath(path.join(real, ...e.relativePath.split("/"))),
                { concurrency: CONC },
              ),
              catFile.fetchBounded(specs, limit),
            ],
            { concurrency: "unbounded" },
          );

          const gitEntries = parsedDiff.filter((_, i) => !internalFlags[i]);

          return { gitEntries, blobs, oversized, untrackedBuf, ignoredBuf };
        }),
      );

      const handled = new Set<string>();

      push(
        yield* Effect.forEach(
          gitEntries,
          (e) =>
            tryIo(w, "compress", async () => {
              handled.add(e.relativePath);

              if (e.status === "D") return delRec(e.relativePath);
              const oldB = e.status === "M" ? blobs.get(e.oldOid) : undefined;
              let newB: Uint8Array | undefined;
              let exec = isExec(e.newMode);

              if (input.targetCommitSha) {
                const over = oversized.get(e.newOid);

                if (over !== undefined) {
                  skipped.push({ relativePath: e.relativePath, sizeBytes: over, mtimeMs: 0 });

                  return null;
                }

                newB = blobs.get(e.newOid);
              } else {
                const live = await readLive(
                  path.join(real, ...e.relativePath.split("/")),
                  e.relativePath,
                );

                if (!live) return null;
                newB = live.bytes;
                exec = live.executable;
              }

              if (!newB) return null;
              const newSha = sha256Hex(newB);

              if (e.status === "M" && oldB) {
                const oldSha = sha256Hex(oldB);

                return oldSha === newSha
                  ? isExec(e.oldMode) === exec
                    ? null
                    : chmodRec(e.relativePath, newSha, exec)
                  : encodeMod(e.relativePath, oldB, oldSha, newB, newSha, exec);
              }

              return encodeFull(e.relativePath, newB, newSha, exec);
            }),
          { concurrency: CONC },
        ),
      );

      if (!input.targetCommitSha) {
        const safeUntracked: string[] = [];

        for (const rel of new Set([
          ...parseNulPaths(untrackedBuf, filter),
          ...parseNulPaths(ignoredBuf, filter),
        ]))
          if (
            !handled.has(rel) &&
            !(yield* fence.isServerInternalPath(path.join(real, ...rel.split("/"))))
          )
            safeUntracked.push(rel);
        const baseMap = new Map((input.baseEntries ?? []).map((b) => [b.relativePath, b]));
        push(
          yield* Effect.forEach(
            safeUntracked,
            (rel) =>
              tryIo(w, "read", async () => {
                handled.add(rel);
                const live = await readLive(path.join(real, ...rel.split("/")), rel);

                return live
                  ? encodeVsBase(rel, live.bytes, live.executable, baseMap.get(rel))
                  : null;
              }),
            { concurrency: CONC },
          ),
        );

        if (input.baseEntries?.length) {
          const tracked = yield* runGit(
            real,
            ["ls-tree", "-r", "--name-only", "-z", input.baseCommitSha],
            w,
          ).pipe(
            Effect.map((out) => new Set(parseNulPaths(out, filter))),
            Effect.orElseSucceed(() => new Set<string>()),
          );

          const extra = input.baseEntries.filter(
            (b) =>
              !handled.has(b.relativePath) &&
              !tracked.has(b.relativePath) &&
              !isExcludedLocalMirrorPath(b.relativePath, filter),
          );

          // Fence every untrusted baseEntry via fence.openFile (Audit 2 M6).
          push(
            yield* Effect.forEach(
              extra,
              (be) =>
                fence
                  .openFile({ workspaceRoot: w, relativePath: be.relativePath, mode: "read" })
                  .pipe(
                    Effect.flatMap((o) =>
                      tryIo(w, "read", async () => {
                        if (o.stat.size > limit) {
                          skipped.push({
                            relativePath: be.relativePath,
                            sizeBytes: o.stat.size,
                            mtimeMs: o.stat.mtimeMs,
                          });

                          return null;
                        }

                        return encodeVsBase(
                          be.relativePath,
                          await readHandleAllBytes(o.handle, o.stat.size),
                          hasExecutableBit(o.stat.mode),
                          be,
                        );
                      }),
                    ),
                    Effect.scoped,
                    Effect.catchTags({
                      LocalMirrorFileNotFoundError: () => Effect.succeed(delRec(be.relativePath)),
                      LocalMirrorPathBlockedError: () => Effect.succeed(null),
                      LocalMirrorWorkspaceUnauthorizedError: () => Effect.succeed(null),
                      LocalMirrorFenceOperationError: () => Effect.succeed(null),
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
          scanHashed(w, authTarget.realWorkspaceRoot, limit, filter),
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
          : (input.baseEntries ?? []).map((b: C.LocalMirrorWorktreeDeltaBaseEntry) => [
              b.relativePath,
              b,
            ]),
      );

      push(
        yield* Effect.forEach(
          [...targetTree.files.values()],
          (tf) =>
            tryIo(w, "compress", async () => {
              const base = baseMap.get(tf.relativePath);

              if (base && base.sha256 === tf.sha256)
                return base.executable === tf.executable
                  ? null
                  : chmodRec(tf.relativePath, tf.sha256, tf.executable);
              const tr = await readRegularFileNoFollow(tf.absPath, limit);

              if (tr.kind !== "ok") return null;
              const tSha = sha256Hex(tr.bytes);

              if (base?.absPath) {
                const br = await readRegularFileNoFollow(base.absPath, limit);

                if (br.kind === "ok")
                  return encodeMod(
                    tf.relativePath,
                    br.bytes,
                    sha256Hex(br.bytes),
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
      const head = (yield* runGit(authTarget.realWorkspaceRoot, ["rev-parse", "HEAD"], w).pipe(
        Effect.orElseSucceed(() => null),
      ))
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
      ...(input.baseWorkspaceRoot !== undefined
        ? { baseWorkspaceRoot: input.baseWorkspaceRoot }
        : undefined),
      ...(input.baseCommitSha !== undefined ? { baseCommitSha: input.baseCommitSha } : undefined),
      ...(targetCommitSha !== undefined ? { targetCommitSha } : undefined),
      ...(input.baseManifestRev !== undefined
        ? { baseManifestRev: input.baseManifestRev }
        : undefined),
      ...(targetManifestRev !== undefined ? { targetManifestRev } : undefined),
    };

    return { deltaCount: records.length, stream: Stream.fromIterable(frameRecords(meta, records)) };
  });

  return LocalMirrorWorktreeDelta.of({ computeDeltaStream });
});

export const layer = Layer.effect(LocalMirrorWorktreeDelta, make);
