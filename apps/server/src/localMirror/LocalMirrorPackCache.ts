// @effect-diagnostics nodeBuiltinImport:off -- Reads fenced workspace files with O_NOFOLLOW/O_NONBLOCK for warm Zstd packs.
import * as NodeFSP from "node:fs/promises";

import * as C from "@t3tools/contracts";
import {
  clampLocalMirrorBulkFileBytes,
  isExcludedLocalMirrorPath,
  isPrecompressedLocalMirrorPath,
} from "@t3tools/shared/localMirrorFilter";
import {
  classifyLocalMirrorWave,
  dedupeLeafDirectories,
  encodeDedupFileRecords,
  encodePackFrame,
  encodePackFrameAsync,
  LOCAL_MIRROR_PACK_ENCODING as E,
  LOCAL_MIRROR_PACK_FRAME_KIND as K,
  shardIndexForLocalMirrorPath,
  shardPackFiles,
  type LocalMirrorPackEncoding,
  type LocalMirrorPackFileInput,
  type LocalMirrorPackFrameKind,
} from "@t3tools/shared/localMirrorPack";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as FilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import {
  batchByBytes,
  readHandleAllBytes,
  readRegularFileNoFollow,
  runWithConcurrency,
  scanFencedWorkspace,
  sha256Hex,
  type ScannedWorkspaceFile,
  type WorkspaceScanResult,
} from "./LocalMirrorWorkspaceScanner.ts";
import * as WatchSvc from "./WorkspaceWatchService.ts";

const BATCH_BYTES = 4 * 1024 * 1024;
const READ_CONC = 32;
const HARD_MULT = 4;
const encMetaJson = Schema.encodeSync(Schema.fromJsonString(C.LocalMirrorPackMetaSchema));
const encDelsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const utf8 = new TextEncoder();

export class LocalMirrorPackCacheIoError extends Schema.TaggedError<LocalMirrorPackCacheIoError>()(
  "LocalMirrorPackCacheIoError",
  {
    workspaceRoot: Schema.String,
    operation: Schema.Literals(["readdir", "read", "compress"]),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Local Mirror pack cache '${this.operation}' failed.`;
  }
}

export class LocalMirrorPackTooLargeError extends Schema.TaggedError<LocalMirrorPackTooLargeError>()(
  "LocalMirrorPackTooLargeError",
  {
    workspaceRoot: Schema.String,
    totalFiles: Schema.Number,
    totalBytes: Schema.Number,
    maxFiles: Schema.Number,
    maxBytes: Schema.Number,
  },
) {
  override get message() {
    return `Local Mirror workspace exceeds pack safety valve (${this.totalFiles}/${this.maxFiles} files, ${this.totalBytes}/${this.maxBytes} bytes).`;
  }
}

export class LocalMirrorPackRevisionMismatchError extends Schema.TaggedError<LocalMirrorPackRevisionMismatchError>()(
  "LocalMirrorPackRevisionMismatchError",
  { workspaceRoot: Schema.String, expectedRevision: Schema.Number, currentRevision: Schema.Number },
) {
  override get message() {
    return `Local Mirror pack revision mismatch (expected ${this.expectedRevision}, current ${this.currentRevision}).`;
  }
}

export type LocalMirrorPackCacheError =
  | Fence.LocalMirrorFenceError
  | LocalMirrorPackCacheIoError
  | LocalMirrorPackTooLargeError
  | LocalMirrorPackRevisionMismatchError;

export interface LocalMirrorPackCacheOptions {
  readonly dirtyRebuildThresholdRatio?: number;
  readonly dirtyRebuildThresholdFiles?: number;
  readonly defaultWave1Shards?: number;
  readonly maxCachedWorkspaces?: number;
  readonly coldZstdLevel?: number;
  readonly safetyValveMaxFiles?: number;
  readonly safetyValveMaxBytes?: number;
}

export interface LocalMirrorPackStreamInput {
  readonly workspaceRoot: string;
  readonly encoding: C.LocalMirrorPackEncodingName;
  readonly wave?: C.LocalMirrorPackWaveQuery;
  readonly shard?: number;
  readonly shards?: number;
  readonly includeWave0?: boolean;
  readonly maxBulkFileBytes?: number;
  readonly filterOverrides?: C.LocalMirrorFilterOverrides;
  readonly expectedRevision?: number;
  readonly allowOverSafetyValve?: boolean;
}

export interface LocalMirrorPackStreamResult {
  readonly cacheStatus: "warm" | "cold";
  readonly revision: number;
  readonly stream: Stream.Stream<Uint8Array, LocalMirrorPackCacheError>;
}

export interface LocalMirrorPackCacheStats {
  readonly isWarm: boolean;
  readonly revision: number;
  readonly rebuildCount: number;
  readonly dirtyCount: number;
  readonly baseFileCount: number;
  readonly waveCounts: readonly number[];
  readonly wave1Shards: number;
  readonly wave1WireBytes: number;
}

export class LocalMirrorPackCache extends Context.Service<
  LocalMirrorPackCache,
  {
    readonly streamPack: (
      input: LocalMirrorPackStreamInput,
    ) => Effect.Effect<LocalMirrorPackStreamResult, LocalMirrorPackCacheError>;
    readonly warmWorkspace: (input: {
      readonly workspaceRoot: string;
      readonly encoding?: C.LocalMirrorPackEncodingName;
      readonly shards?: number;
      readonly maxBulkFileBytes?: number;
      readonly filterOverrides?: C.LocalMirrorFilterOverrides;
      readonly allowOverSafetyValve?: boolean;
    }) => Effect.Effect<LocalMirrorPackCacheStats, LocalMirrorPackCacheError>;
    readonly markDirty: (input: {
      readonly workspaceRoot: string;
      readonly paths: readonly string[];
      readonly kind?: "modified" | "deleted";
      readonly isDirectory?: boolean;
    }) => Effect.Effect<void>;
    readonly getCacheStats: (
      workspaceRoot: string,
    ) => Effect.Effect<LocalMirrorPackCacheStats | null>;
    readonly getWarmPackMeta: (
      workspaceRoot: string,
      options?: {
        readonly maxBulkFileBytes?: number;
        readonly shards?: number;
        readonly filterOverrides?: C.LocalMirrorFilterOverrides;
        readonly allowBoundedDirty?: { readonly maxFiles: number; readonly maxBytes: number };
      },
    ) => Effect.Effect<C.LocalMirrorPackMeta | null>;
    readonly awaitPendingRebuilds: () => Effect.Effect<void>;
  }
>()("wino/localMirror/LocalMirrorPackCache") {}

interface Snapshot {
  readonly dirs: readonly string[];
  readonly symlinks: readonly C.LocalMirrorPackSymlinkEntry[];
  readonly leafDirs: readonly string[];
  readonly prodLeafDirs: readonly string[];
  readonly waves: readonly [
    readonly ScannedWorkspaceFile[],
    readonly ScannedWorkspaceFile[],
    readonly ScannedWorkspaceFile[],
    readonly ScannedWorkspaceFile[],
  ];
  readonly skippedLargeFiles: readonly C.LocalMirrorSkippedLargeFile[];
  readonly skippedSymlinks: readonly C.LocalMirrorSkippedSymlink[];
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly waveBytes: readonly [number, number, number, number];
}

interface WarmPack {
  readonly encoding: C.LocalMirrorPackEncodingName;
  meta: C.LocalMirrorPackMeta;
  metaFrame: Uint8Array;
  readonly w0: readonly Uint8Array[];
  readonly w1Shards: readonly (readonly Uint8Array[])[];
  readonly w2: readonly Uint8Array[];
  readonly w3: readonly Uint8Array[];
  readonly waveCounts: readonly [number, number, number, number];
  readonly wave1WireBytes: number;
  readonly baseFileCount: number;
}

interface Entry {
  readonly realRoot: string;
  readonly w: string;
  readonly limit: number;
  readonly shards: number;
  readonly filter: C.LocalMirrorFilterOverrides;
  revision: number;
  rebuildCount: number;
  dirtySeq: number;
  readonly warmPacks: Map<C.LocalMirrorPackEncodingName, WarmPack>;
  readonly requestedEncs: Set<C.LocalMirrorPackEncodingName>;
  readonly dirty: Map<string, { readonly kind: "modified" | "deleted"; readonly seq: number }>;
  rebuilding: boolean;
  rebuildAgain: boolean;
  lastAccess: number;
}

const encOf = (n: C.LocalMirrorPackEncodingName): LocalMirrorPackEncoding =>
  n === "gzip" ? E.GZIP : E.ZSTD;

const DONE_F = encodePackFrame(K.DONE, E.RAW, new Uint8Array(0));
const W0_DONE = encodePackFrame(K.WAVE0_DONE, E.RAW, new Uint8Array(0));
const W1_DONE = encodePackFrame(K.WAVE1_DONE, E.RAW, new Uint8Array(0));
const W2_DONE = encodePackFrame(K.WAVE2_DONE, E.RAW, new Uint8Array(0));

const ioErr = (w: string, op: "readdir" | "read" | "compress") => (cause: unknown) =>
  new LocalMirrorPackCacheIoError({ workspaceRoot: w, operation: op, cause });

const tryIo = <A>(w: string, op: "readdir" | "read" | "compress", fn: () => Promise<A>) =>
  Effect.tryPromise({ try: fn, catch: ioErr(w, op) });

const extLower = (p: string) => {
  const b = p.slice(p.lastIndexOf("/") + 1);
  const d = b.lastIndexOf(".");

  return d <= 0 ? "" : b.slice(d).toLowerCase();
};

const encodeMeta = (
  m: C.LocalMirrorPackMeta,
  enc: LocalMirrorPackEncoding,
  zl: number,
  gl: number,
) =>
  encodePackFrame(K.META, enc, utf8.encode(encMetaJson(m)), {
    zstdLevel: zl,
    enableLdm: false,
    gzipLevel: gl,
  });

function toSnapshot(s: WorkspaceScanResult): Snapshot {
  const waves: [
    ScannedWorkspaceFile[],
    ScannedWorkspaceFile[],
    ScannedWorkspaceFile[],
    ScannedWorkspaceFile[],
  ] = [[], [], [], []];

  const waveBytes: [number, number, number, number] = [0, 0, 0, 0];
  let totalBytes = 0;

  for (const f of s.files) {
    const idx = classifyLocalMirrorWave(f.relativePath, f.sizeBytes);
    waves[idx].push(f);
    waveBytes[idx] += f.sizeBytes;
    totalBytes += f.sizeBytes;
  }

  for (const list of waves)
    list.sort(
      (a, b) =>
        extLower(a.relativePath).localeCompare(extLower(b.relativePath)) ||
        a.relativePath.localeCompare(b.relativePath),
    );
  const dirs = s.dirs.map((d) => d.relativePath);
  const prod: string[] = [];

  for (const f of [...waves[0], ...waves[1]]) {
    const dir = f.relativePath.slice(0, Math.max(0, f.relativePath.lastIndexOf("/")));

    if (dir) prod.push(dir);
  }

  return {
    dirs,
    symlinks: s.symlinks.map((l) => ({ relativePath: l.relativePath, target: l.target })),
    leafDirs: dedupeLeafDirectories(dirs),
    prodLeafDirs: dedupeLeafDirectories(prod),
    waves,
    skippedLargeFiles: s.skippedLargeFiles,
    skippedSymlinks: s.skippedSymlinks,
    totalFiles: s.files.length,
    totalBytes,
    waveBytes,
  };
}

const buildMeta = (
  e: Entry,
  s: Snapshot,
  revision: number,
  waveCounts: readonly number[],
  wave1WireBytes: number,
): C.LocalMirrorPackMeta => ({
  workspaceRoot: e.w,
  dirs: [...s.dirs],
  skippedLargeFiles: [...s.skippedLargeFiles],
  totalFiles: waveCounts.reduce((a, b) => a + b, 0),
  totalBytes: s.totalBytes,
  revision,
  waveCounts: [...waveCounts],
  waveBytes: [...s.waveBytes],
  wave1WireBytes,
  wave1Shards: e.shards,
  leafDirs: [...s.leafDirs],
  prodLeafDirs: [...s.prodLeafDirs],
  appliedFilter: e.filter,
  ...(s.symlinks.length ? { symlinks: [...s.symlinks] } : undefined),
  ...(s.skippedSymlinks.length ? { skippedSymlinks: [...s.skippedSymlinks] } : undefined),
});

function selectWave<T>(
  wave: C.LocalMirrorPackWaveQuery,
  shard: number | undefined,
  incW0: boolean,
  p: { readonly meta: T; readonly w0: T; readonly w1: T; readonly w2: T; readonly w3: T },
): T[] {
  if (wave === "all") return [p.meta, p.w0, p.w1, p.w2, p.w3];

  if (wave === "0") return [p.meta, p.w0];

  if (wave === "1") return shard === 0 && incW0 ? [p.meta, p.w0, p.w1] : [p.w1];

  return wave === "2" ? [p.w2] : [p.w3];
}

async function loadFiles(files: readonly ScannedWorkspaceFile[], limit: number) {
  const res = await runWithConcurrency(files, READ_CONC, async (f) => {
    const r = await readRegularFileNoFollow(f.absolutePath, limit);

    return r.kind === "ok"
      ? ({
          relativePath: f.relativePath,
          sha256: sha256Hex(r.bytes),
          executable: r.executable,
          bytes: r.bytes,
        } satisfies LocalMirrorPackFileInput)
      : null;
  });

  return res.filter((x): x is LocalMirrorPackFileInput => x !== null);
}

async function compressWave(
  files: readonly LocalMirrorPackFileInput[],
  kind: LocalMirrorPackFrameKind,
  enc: LocalMirrorPackEncoding,
  zl: number,
  ldm: boolean,
  gl: number,
): Promise<readonly Uint8Array[]> {
  if (!files.length) return [];
  const frames: Uint8Array[] = [];
  const raw = files.filter((f) => isPrecompressedLocalMirrorPath(f.relativePath));
  const comp = files.filter((f) => !isPrecompressedLocalMirrorPath(f.relativePath));

  for (const batch of batchByBytes(comp, BATCH_BYTES, (f) => f.bytes.byteLength)) {
    const rec = encodeDedupFileRecords(batch);

    // Clamp Zstd windowLog to batch size so decompressors don't reserve 64 MB per stream.
    const opts = ldm
      ? {
          zstdLevel: zl,
          enableLdm: true,
          windowLog: Math.min(26, Math.max(17, Math.ceil(Math.log2(Math.max(1, rec.byteLength))))),
          gzipLevel: gl,
        }
      : { zstdLevel: zl, enableLdm: false, gzipLevel: gl };

    frames.push(await encodePackFrameAsync(kind, enc, rec, opts));
  }

  for (const batch of batchByBytes(raw, BATCH_BYTES, (f) => f.bytes.byteLength))
    frames.push(await encodePackFrameAsync(kind, E.RAW, encodeDedupFileRecords(batch)));

  return frames;
}

const buildWarmPack = (
  e: Entry,
  snap: Snapshot,
  encoding: C.LocalMirrorPackEncodingName,
  rev: number,
) =>
  tryIo(e.w, "compress", async (): Promise<WarmPack> => {
    const enc = encOf(encoding);

    const pack = async (
      fs: readonly ScannedWorkspaceFile[],
      kind: LocalMirrorPackFrameKind,
      zl: number,
      ldm: boolean,
      gl: number,
    ) => {
      const loaded = await loadFiles(fs, e.limit);

      return { count: loaded.length, frames: await compressWave(loaded, kind, enc, zl, ldm, gl) };
    };

    // Sequential waves/shards bound peak RAM (H6); never set ZSTD_c_nbWorkers > 0.
    const w0 = await pack(snap.waves[0], K.WAVE0, 3, false, 6);
    const w1Shards: (readonly Uint8Array[])[] = [];
    let w1Count = 0;

    for (const s of shardPackFiles(snap.waves[1], e.shards)) {
      const p = await pack(s, K.WAVE1, 6, true, 6);
      w1Count += p.count;
      w1Shards.push(p.frames);
    }

    const w2 = await pack(snap.waves[2], K.WAVE2, 6, true, 6);
    const w3 = await pack(snap.waves[3], K.WAVE3, 3, false, 3);

    const wave1WireBytes = w1Shards.reduce(
      (sum, sf) => sum + sf.reduce((a, f) => a + f.byteLength, 0),
      0,
    );

    const waveCounts: [number, number, number, number] = [w0.count, w1Count, w2.count, w3.count];
    const meta = buildMeta(e, snap, rev, waveCounts, wave1WireBytes);

    const metaFrame = await encodePackFrameAsync(K.META, enc, utf8.encode(encMetaJson(meta)), {
      zstdLevel: 3,
      enableLdm: false,
      gzipLevel: 3,
    });

    return {
      encoding,
      meta,
      metaFrame,
      w0: w0.frames,
      w1Shards,
      w2: w2.frames,
      w3: w3.frames,
      waveCounts,
      wave1WireBytes,
      baseFileCount: meta.totalFiles,
    };
  });

const toStats = (e: Entry): LocalMirrorPackCacheStats => {
  const p = e.warmPacks.get("zstd") ?? e.warmPacks.values().next().value;

  return {
    isWarm: p !== undefined,
    revision: e.revision,
    rebuildCount: e.rebuildCount,
    dirtyCount: e.dirty.size,
    baseFileCount: p?.baseFileCount ?? 0,
    waveCounts: p?.waveCounts ?? [0, 0, 0, 0],
    wave1Shards: e.shards,
    wave1WireBytes: p?.wave1WireBytes ?? 0,
  };
};

const make = Effect.fnUntraced(function* (options?: LocalMirrorPackCacheOptions) {
  const path = yield* Path.Path;
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const filterRes = yield* Effect.serviceOption(FilterResolver.LocalMirrorProjectFilterResolver);
  const watchSvc = yield* Effect.serviceOption(WatchSvc.WorkspaceWatchService);
  const scope = yield* Scope.Scope;

  const dirtyRatio = options?.dirtyRebuildThresholdRatio ?? 0.05;
  const dirtyFiles = options?.dirtyRebuildThresholdFiles ?? 200;
  const defShards = options?.defaultWave1Shards ?? C.LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS;
  const maxCached = options?.maxCachedWorkspaces ?? 8;
  const coldLvl = options?.coldZstdLevel ?? 1;
  const svFiles = options?.safetyValveMaxFiles ?? C.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES;
  const svBytes = options?.safetyValveMaxBytes ?? C.LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES;

  const entries = new Map<string, Entry>();
  const watchScopes = new Map<string, Scope.Closeable>();
  const scans = new Map<string, Deferred.Deferred<Snapshot, LocalMirrorPackCacheError>>();
  const rebuilds = new Set<Deferred.Deferred<void>>();
  let seq = 0;

  const fKey = (f: C.LocalMirrorFilterOverrides) =>
    JSON.stringify([f.includeGlobs, f.excludeGlobs]);

  const cKey = (r: string, l: number, s: number, f: C.LocalMirrorFilterOverrides) =>
    `${r}\0${l}\0${s}\0${fKey(f)}`;

  const checkValve = (w: string, totalFiles: number, totalBytes: number, allowOver: boolean) => {
    const maxFiles = allowOver ? svFiles * HARD_MULT : svFiles;
    const maxBytes = allowOver ? svBytes * HARD_MULT : svBytes;

    return totalFiles > maxFiles || totalBytes > maxBytes
      ? Effect.fail(
          new LocalMirrorPackTooLargeError({
            workspaceRoot: w,
            totalFiles,
            totalBytes,
            maxFiles,
            maxBytes,
          }),
        )
      : Effect.void;
  };

  const scan = Effect.fnUntraced(function* (e: Entry) {
    const key = `${e.realRoot}\0${e.limit}\0${fKey(e.filter)}`;
    const cur = scans.get(key);

    if (cur) return yield* Deferred.await(cur);
    const def = yield* Deferred.make<Snapshot, LocalMirrorPackCacheError>();
    scans.set(key, def);

    const exit = yield* scanFencedWorkspace({
      path,
      fence,
      realWorkspaceRoot: e.realRoot,
      filter: e.filter,
      maxBulkFileBytes: e.limit,
    }).pipe(Effect.map(toSnapshot), Effect.mapError(ioErr(e.w, "readdir")), Effect.exit);

    scans.delete(key);
    yield* Deferred.done(def, exit);

    return yield* exit;
  });

  const commit = (
    e: Entry,
    packs: readonly WarmPack[],
    buildRev: number,
    before: ReadonlyMap<string, { readonly seq: number }>,
  ) => {
    const rev = Math.max(e.revision + 1, buildRev);

    for (const p of packs) {
      if (rev !== buildRev) {
        p.meta = { ...p.meta, revision: rev };
        p.metaFrame = encodeMeta(p.meta, encOf(p.encoding), 3, 3);
      }

      e.warmPacks.set(p.encoding, p);
    }

    e.revision = rev;
    e.rebuildCount++;

    for (const [p, prev] of before) if (e.dirty.get(p)?.seq === prev.seq) e.dirty.delete(p);
  };

  const scheduleRebuild = Effect.fnUntraced(function* (
    e: Entry,
    encs: readonly C.LocalMirrorPackEncodingName[],
  ) {
    for (const enc of encs) e.requestedEncs.add(enc);

    if (e.rebuilding) {
      e.rebuildAgain = true;

      return;
    }

    e.rebuilding = true;
    const done = yield* Deferred.make<void>();
    rebuilds.add(done);
    yield* Effect.gen(function* () {
      while (true) {
        e.rebuildAgain = false;
        const before = new Map(e.dirty);
        const snap = yield* scan(e);
        yield* checkValve(e.w, snap.totalFiles, snap.totalBytes, false);

        const targets = new Set<C.LocalMirrorPackEncodingName>([
          ...e.warmPacks.keys(),
          ...e.requestedEncs,
        ]);

        if (!targets.size) targets.add("zstd");
        const rev = e.revision + 1;
        const packs: WarmPack[] = [];

        for (const enc of targets) packs.push(yield* buildWarmPack(e, snap, enc, rev));
        e.requestedEncs.clear();
        commit(e, packs, rev, before);

        if (!e.rebuildAgain) break;
      }
    }).pipe(
      Effect.ignoreCause,
      Effect.ensuring(
        Effect.sync(() => {
          e.rebuilding = false;
          rebuilds.delete(done);
          Deferred.doneUnsafe(done, Exit.void);
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  const buildOverlay = Effect.fnUntraced(function* (
    e: Entry,
    encoding: C.LocalMirrorPackEncodingName,
    wave: C.LocalMirrorPackWaveQuery,
    shard: number | undefined,
    incW0: boolean,
  ): Effect.fn.Return<
    {
      readonly frames: readonly Uint8Array[];
      readonly suppressed: readonly string[];
      readonly extraLarge: readonly C.LocalMirrorSkippedLargeFile[];
    },
    LocalMirrorPackCacheIoError
  > {
    if (!e.dirty.size) return { frames: [], suppressed: [], extraLarge: [] };
    const mods: string[] = [];
    const dels: string[] = [];
    const suppressed = new Set<string>();
    const extraLarge: C.LocalMirrorSkippedLargeFile[] = [];
    let rebuild = false;

    for (const [rel, d] of e.dirty) {
      if (isExcludedLocalMirrorPath(rel, e.filter)) continue;
      suppressed.add(rel);
      (d.kind === "deleted" ? dels : mods).push(rel);
    }

    const loaded: LocalMirrorPackFileInput[] = [];

    for (const rel of mods) {
      const st = yield* fence
        .resolvePath({ workspaceRoot: e.w, relativePath: rel, mode: "stat" })
        .pipe(Effect.orElseSucceed(() => null));

      if (st?.isSymlink) {
        dels.push(rel);
        rebuild = true;
        continue;
      }

      const opened = yield* fence
        .openFile({ workspaceRoot: e.w, relativePath: rel, mode: "read" })
        .pipe(
          Effect.flatMap((file) =>
            tryIo(e.w, "read", async (): Promise<LocalMirrorPackFileInput | "big"> => {
              if (file.stat.size > e.limit) {
                extraLarge.push({
                  relativePath: rel,
                  sizeBytes: file.stat.size,
                  mtimeMs: file.stat.mtimeMs,
                });

                return "big";
              }

              const bytes = await readHandleAllBytes(file.handle, file.stat.size);

              return {
                relativePath: rel,
                sha256: sha256Hex(bytes),
                executable: (file.stat.mode & 0o111) !== 0,
                bytes,
              };
            }),
          ),
          Effect.scoped,
          Effect.catchTags({
            LocalMirrorFileNotFoundError: () => {
              dels.push(rel);

              return Effect.succeed(null);
            },
            LocalMirrorPathBlockedError: (err) => {
              if (err.reason === "not_regular_file") rebuild = true;

              return Effect.succeed(null);
            },
            LocalMirrorWorkspaceUnauthorizedError: () => Effect.succeed(null),
            LocalMirrorFenceOperationError: () => Effect.succeed(null),
          }),
        );

      if (opened === "big") {
        dels.push(rel);
        continue;
      }

      if (!opened) continue;
      const fw = classifyLocalMirrorWave(opened.relativePath, opened.bytes.byteLength);

      const shardOk =
        shard === undefined ||
        (fw === 1 && shardIndexForLocalMirrorPath(opened.relativePath, e.shards) === shard) ||
        (shard === 0 && incW0 && fw === 0);

      if (
        wave === "all" ||
        (wave === "0" && fw === 0) ||
        (wave === "1" && shardOk && (fw === 1 || (incW0 && fw === 0))) ||
        (wave === "2" && fw === 2) ||
        (wave === "3" && fw === 3)
      )
        loaded.push(opened);
    }

    const frames: Uint8Array[] = loaded.length
      ? [
          ...(yield* tryIo(e.w, "compress", () =>
            compressWave(loaded, K.OVERLAY, encOf(encoding), coldLvl, false, 1),
          )),
        ]
      : [];

    if (rebuild && !e.rebuilding) yield* scheduleRebuild(e, [encoding]);
    const uniqDels = [...new Set(dels)].sort();

    if (uniqDels.length) {
      const reqDels =
        wave === "all" || wave === "0" || (wave === "1" && (shard === undefined || shard === 0))
          ? uniqDels
          : wave === "1" && shard !== undefined
            ? uniqDels.filter((p) => shardIndexForLocalMirrorPath(p, e.shards) === shard)
            : [];

      if (reqDels.length)
        frames.push(encodePackFrame(K.OVERLAY_DELETES, E.RAW, utf8.encode(encDelsJson(reqDels))));
    }

    return { frames, suppressed: [...suppressed].sort(), extraLarge };
  });

  const getOrCreate = Effect.fnUntraced(function* (
    realRoot: string,
    w: string,
    limit: number,
    shards: number,
    filter: C.LocalMirrorFilterOverrides,
  ) {
    const key = cKey(realRoot, limit, shards, filter);
    let e = entries.get(key);

    if (!e) {
      e = {
        realRoot,
        w,
        limit,
        shards,
        filter,
        revision: 0,
        rebuildCount: 0,
        dirtySeq: 0,
        warmPacks: new Map(),
        requestedEncs: new Set(),
        dirty: new Map(),
        rebuilding: false,
        rebuildAgain: false,
        lastAccess: ++seq,
      };
      entries.set(key, e);

      while (entries.size > maxCached) {
        let oldK: string | null = null;
        let oldS = Number.POSITIVE_INFINITY;

        for (const [k, v] of entries)
          if (v.lastAccess < oldS) {
            oldS = v.lastAccess;
            oldK = k;
          }

        if (!oldK) break;
        const rem = entries.get(oldK);
        entries.delete(oldK);

        if (rem && ![...entries.values()].some((v) => v.realRoot === rem.realRoot)) {
          const ws = watchScopes.get(rem.realRoot);

          if (ws) {
            watchScopes.delete(rem.realRoot);
            yield* Scope.close(ws, Exit.void).pipe(Effect.ignore);
          }
        }
      }
    } else e.lastAccess = ++seq;

    if (Option.isSome(watchSvc) && !watchScopes.has(realRoot)) {
      const wScope = yield* Scope.fork(scope);
      watchScopes.set(realRoot, wScope);

      const sOpt = yield* watchSvc.value
        .watch({
          watchId: `pack-cache:${realRoot}`,
          workspaceRoot: w,
          supportsZstdDictDelta: false,
          pathsOnly: true,
        })
        .pipe(Effect.provideService(Scope.Scope, wScope), Effect.option);

      if (Option.isNone(sOpt)) {
        watchScopes.delete(realRoot);
        yield* Scope.close(wScope, Exit.void).pipe(Effect.ignore);
      } else {
        yield* Stream.runForEach(sOpt.value, (m) => {
          if (m.type === "delta")
            return markDirty({ workspaceRoot: w, paths: [m.relativePath], kind: "modified" });

          if (m.type === "invalidate")
            return markDirty({
              workspaceRoot: w,
              paths: [m.relativePath],
              kind: m.kind,
              isDirectory: m.entryKind === "dir",
            });

          if (m.type === "rescan_required")
            return Effect.forEach(
              [...entries.values()].filter((x) => x.realRoot === realRoot),
              (x) => scheduleRebuild(x, ["zstd"]),
              { discard: true },
            );

          return Effect.void;
        }).pipe(Effect.ignoreCause, Effect.forkIn(wScope));
      }
    }

    return e;
  });

  const warmWorkspace: LocalMirrorPackCache["Service"]["warmWorkspace"] = Effect.fn(
    "LocalMirrorPackCache.warmWorkspace",
  )(function* (input) {
    const auth = yield* fence.authorizeWorkspaceRoot(input.workspaceRoot);

    const e = yield* getOrCreate(
      auth.realWorkspaceRoot,
      input.workspaceRoot,
      clampLocalMirrorBulkFileBytes(input.maxBulkFileBytes),
      input.shards ?? defShards,
      yield* FilterResolver.resolveOptionalFilter(
        filterRes,
        input.workspaceRoot,
        input.filterOverrides,
      ),
    );

    const before = new Map(e.dirty);
    const snap = yield* scan(e);
    yield* checkValve(e.w, snap.totalFiles, snap.totalBytes, input.allowOverSafetyValve === true);
    const rev = e.revision + 1;
    commit(e, [yield* buildWarmPack(e, snap, input.encoding ?? "zstd", rev)], rev, before);

    return toStats(e);
  });

  const streamPack: LocalMirrorPackCache["Service"]["streamPack"] = Effect.fn(
    "LocalMirrorPackCache.streamPack",
  )(function* (input) {
    const auth = yield* fence.authorizeWorkspaceRoot(input.workspaceRoot);
    const wave: C.LocalMirrorPackWaveQuery = input.wave ?? "all";
    const incW0 = input.includeWave0 === true;

    const e = yield* getOrCreate(
      auth.realWorkspaceRoot,
      input.workspaceRoot,
      clampLocalMirrorBulkFileBytes(input.maxBulkFileBytes),
      input.shards ?? defShards,
      yield* FilterResolver.resolveOptionalFilter(
        filterRes,
        input.workspaceRoot,
        input.filterOverrides,
      ),
    );

    if (input.expectedRevision !== undefined && e.revision !== input.expectedRevision)
      return yield* new LocalMirrorPackRevisionMismatchError({
        workspaceRoot: e.w,
        expectedRevision: input.expectedRevision,
        currentRevision: e.revision,
      });

    const enc = encOf(input.encoding);
    const warm = e.warmPacks.get(input.encoding);

    if (warm) {
      yield* checkValve(
        e.w,
        warm.meta.totalFiles,
        warm.meta.totalBytes,
        input.allowOverSafetyValve === true,
      );
      const ov = yield* buildOverlay(e, input.encoding, wave, input.shard, incW0);

      const metaFrame =
        ov.suppressed.length || ov.extraLarge.length || warm.meta.revision !== e.revision
          ? encodeMeta(
              {
                ...warm.meta,
                revision: e.revision,
                skippedLargeFiles: ov.extraLarge.length
                  ? [
                      ...warm.meta.skippedLargeFiles.filter(
                        (s) => !ov.extraLarge.some((x) => x.relativePath === s.relativePath),
                      ),
                      ...ov.extraLarge,
                    ]
                  : warm.meta.skippedLargeFiles,
                ...(ov.suppressed.length ? { suppressedBasePaths: ov.suppressed } : undefined),
              },
              enc,
              coldLvl,
              1,
            )
          : warm.metaFrame;

      const frames = selectWave(wave, input.shard, incW0, {
        meta: [metaFrame],
        w0: [...warm.w0, W0_DONE],
        w1: [
          ...(input.shard !== undefined
            ? (warm.w1Shards[input.shard] ?? [])
            : warm.w1Shards.flat()),
          W1_DONE,
        ],
        w2: [...warm.w2, W2_DONE],
        w3: [...warm.w3],
      }).flat();

      frames.push(...ov.frames, DONE_F);

      return {
        cacheStatus: "warm" as const,
        revision: e.revision,
        stream: Stream.fromIterable(frames),
      };
    }

    const snap = yield* scan(e);
    yield* checkValve(e.w, snap.totalFiles, snap.totalBytes, input.allowOverSafetyValve === true);

    if (!e.rebuilding) yield* scheduleRebuild(e, [input.encoding]);
    else e.requestedEncs.add(input.encoding);

    const w1Shards = shardPackFiles(snap.waves[1], e.shards);

    const metaFrame = encodeMeta(
      buildMeta(
        e,
        snap,
        e.revision,
        snap.waves.map((w) => w.length),
        Math.max(snap.waves[1].length ? 1 : 0, Math.round(snap.waveBytes[1] * 0.3)),
      ),
      enc,
      coldLvl,
      1,
    );

    const coldWave = (
      files: readonly ScannedWorkspaceFile[],
      kind: LocalMirrorPackFrameKind,
      done: Uint8Array | null,
    ) => {
      const data = Stream.fromIterable(batchByBytes(files, BATCH_BYTES, (f) => f.sizeBytes)).pipe(
        Stream.mapEffect((b) =>
          tryIo(e.w, "compress", async () =>
            compressWave(await loadFiles(b, e.limit), kind, enc, coldLvl, false, 1),
          ),
        ),
        Stream.flatMap((fs) => Stream.fromIterable(fs)),
      );

      return done ? Stream.concat(data, Stream.succeed(done)) : data;
    };

    const parts = selectWave(wave, input.shard, incW0, {
      meta: Stream.succeed(metaFrame),
      w0: coldWave(snap.waves[0], K.WAVE0, W0_DONE),
      w1: coldWave(
        input.shard !== undefined ? (w1Shards[input.shard] ?? []) : snap.waves[1],
        K.WAVE1,
        W1_DONE,
      ),
      w2: coldWave(snap.waves[2], K.WAVE2, W2_DONE),
      w3: coldWave(snap.waves[3], K.WAVE3, null),
    });

    parts.push(Stream.succeed(DONE_F));

    return {
      cacheStatus: "cold" as const,
      revision: e.revision,
      stream: parts.reduce((a, b) => Stream.concat(a, b)),
    };
  });

  const markDirty: LocalMirrorPackCache["Service"]["markDirty"] = Effect.fn(
    "LocalMirrorPackCache.markDirty",
  )(function* (input) {
    const real = yield* Effect.promise(() =>
      NodeFSP.realpath(input.workspaceRoot).catch(() => path.resolve(input.workspaceRoot)),
    );

    const kind = input.kind ?? "modified";

    for (const e of entries.values()) {
      if (e.realRoot !== real) continue;
      let changed = false;

      for (const raw of input.paths) {
        const norm = raw
          .replace(/\\/g, "/")
          .replace(/^\/+|\/+$/g, "")
          .normalize("NFC");

        if (!norm || isExcludedLocalMirrorPath(norm, e.filter)) continue;
        e.dirty.set(norm, { kind, seq: ++e.dirtySeq });
        changed = true;
      }

      if (!changed) continue;
      e.revision++;

      const base =
        (e.warmPacks.get("zstd") ?? e.warmPacks.values().next().value)?.baseFileCount ?? 0;

      if (
        input.isDirectory ||
        e.dirty.size > dirtyFiles ||
        (base > 0 && e.dirty.size / base > dirtyRatio)
      )
        yield* scheduleRebuild(e, ["zstd"]);
    }
  });

  const getCacheStats: LocalMirrorPackCache["Service"]["getCacheStats"] = Effect.fn(
    "LocalMirrorPackCache.getCacheStats",
  )(function* (w) {
    const real = yield* Effect.promise(() => NodeFSP.realpath(w).catch(() => path.resolve(w)));

    for (const e of entries.values()) if (e.realRoot === real) return toStats(e);

    return null;
  });

  const getWarmPackMeta: LocalMirrorPackCache["Service"]["getWarmPackMeta"] = Effect.fn(
    "LocalMirrorPackCache.getWarmPackMeta",
  )(function* (w, o) {
    const auth = yield* fence.authorizeWorkspaceRoot(w).pipe(Effect.option);

    if (Option.isNone(auth)) return null;

    const e = entries.get(
      cKey(
        auth.value.realWorkspaceRoot,
        clampLocalMirrorBulkFileBytes(o?.maxBulkFileBytes),
        o?.shards ?? defShards,
        yield* FilterResolver.resolveOptionalFilter(filterRes, w, o?.filterOverrides),
      ),
    );

    if (!e) return null;
    const meta = (e.warmPacks.get("zstd") ?? e.warmPacks.values().next().value)?.meta ?? null;

    if (!meta) return null;

    if (e.dirty.size > 0) {
      const b = o?.allowBoundedDirty;

      if (
        !b ||
        e.dirty.size > 32 ||
        meta.totalFiles + e.dirty.size > b.maxFiles ||
        meta.totalBytes + e.dirty.size * e.limit > b.maxBytes
      )
        return null;
    }

    return meta;
  });

  const awaitPendingRebuilds: LocalMirrorPackCache["Service"]["awaitPendingRebuilds"] = Effect.fn(
    "LocalMirrorPackCache.awaitPendingRebuilds",
  )(function* () {
    while (rebuilds.size > 0)
      yield* Effect.forEach([...rebuilds], Deferred.await, { discard: true });
  });

  return LocalMirrorPackCache.of({
    streamPack,
    warmWorkspace,
    markDirty,
    getCacheStats,
    getWarmPackMeta,
    awaitPendingRebuilds,
  });
});

export const layer = (options?: LocalMirrorPackCacheOptions) =>
  Layer.effect(LocalMirrorPackCache, make(options));
