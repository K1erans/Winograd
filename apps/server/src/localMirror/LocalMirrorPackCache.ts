// oxlint-disable effecttsgo/node-builtin-import -- Reads fenced workspace files with O_NOFOLLOW/O_NONBLOCK for warm Zstd packs.
import * as NodeFSP from "node:fs/promises";

import * as C from "@t3tools/contracts/localMirror";
import * as Filter from "@t3tools/shared/localMirrorFilter";
import * as Pack from "@t3tools/shared/localMirrorPack";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as S from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as GitObjects from "./LocalMirrorGitObjects.ts";
import * as FilterResolver from "./LocalMirrorProjectFilterResolver.ts";
import * as Fence from "./LocalMirrorWorkspaceFence.ts";
import * as Scan from "./LocalMirrorWorkspaceScanner.ts";
import * as WatchSvc from "./WorkspaceWatchService.ts";

const [E, K] = [Pack.LOCAL_MIRROR_PACK_ENCODING, Pack.LOCAL_MIRROR_PACK_FRAME_KIND];
const [BATCH_BYTES, READ_CONC, HARD_MULT] = [4 * 1024 * 1024, 32, 4];
const encMetaJson = S.encodeSync(S.fromJsonString(C.LocalMirrorPackMetaSchema));
const encDelsJson = S.encodeSync(S.fromJsonString(S.Array(S.String)));
const utf8 = new TextEncoder();
const N = S.Number;

export class LocalMirrorPackCacheIoError extends S.TaggedError<LocalMirrorPackCacheIoError>()(
  "LocalMirrorPackCacheIoError",
  {
    workspaceRoot: S.String,
    operation: S.Literals(["readdir", "read", "compress"]),
    cause: S.Defect(),
  },
) {
  override get message() {
    return `Local Mirror pack cache '${this.operation}' failed.`;
  }
}

export class LocalMirrorPackTooLargeError extends S.TaggedError<LocalMirrorPackTooLargeError>()(
  "LocalMirrorPackTooLargeError",
  { workspaceRoot: S.String, totalFiles: N, totalBytes: N, maxFiles: N, maxBytes: N },
) {
  override get message() {
    return `Local Mirror workspace exceeds pack safety valve (${this.totalFiles}/${this.maxFiles} files, ${this.totalBytes}/${this.maxBytes} bytes).`;
  }
}

export class LocalMirrorPackRevisionMismatchError extends S.TaggedError<LocalMirrorPackRevisionMismatchError>()(
  "LocalMirrorPackRevisionMismatchError",
  { workspaceRoot: S.String, expectedRevision: N, currentRevision: N },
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

type Svc = LocalMirrorPackCache["Service"];

type Enc = C.LocalMirrorPackEncodingName;

type Snapshot = ReturnType<typeof toSnapshot> & { readonly gen: number };

type WarmPack = Effect.Success<ReturnType<typeof buildWarmPack>>;

type Entry = ReturnType<typeof mkEntry>;

type Scanned = Scan.ScannedWorkspaceFile;

const mkEntry = (
  realRoot: string,
  w: string,
  limit: number,
  shards: number,
  filter: C.LocalMirrorFilterOverrides,
  lastAccess: number,
) => ({
  realRoot,
  w,
  limit,
  shards,
  filter,
  revision: 0,
  rebuildCount: 0,
  dirtySeq: 0,
  scanGen: 0,
  warmPacks: new Map<Enc, WarmPack>(),
  requestedEncs: new Set<Enc>(),
  dirty: new Map<string, { readonly kind: "modified" | "deleted"; readonly seq: number }>(),
  rebuilding: false,
  rebuildAgain: false,
  lastAccess,
});

const encOf = (n: Enc): Pack.LocalMirrorPackEncoding => (n === "gzip" ? E.GZIP : E.ZSTD);
const anyWarm = (e: Entry) => e.warmPacks.get("zstd") ?? e.warmPacks.values().next().value;

const emptyFrame = (k: Pack.LocalMirrorPackFrameKind) =>
  Pack.encodePackFrame(k, E.RAW, new Uint8Array(0));

const DONE_F = emptyFrame(K.DONE);
const W0_DONE = emptyFrame(K.WAVE0_DONE);
const W1_DONE = emptyFrame(K.WAVE1_DONE);
const W2_DONE = emptyFrame(K.WAVE2_DONE);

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
  enc: Pack.LocalMirrorPackEncoding,
  zl: number,
  gl: number,
) =>
  Pack.encodePackFrame(K.META, enc, utf8.encode(encMetaJson(m)), {
    zstdLevel: zl,
    enableLdm: false,
    gzipLevel: gl,
  });

function toSnapshot(s: Scan.WorkspaceScanResult) {
  const waves: [Scanned[], Scanned[], Scanned[], Scanned[]] = [[], [], [], []];
  const waveBytes: [number, number, number, number] = [0, 0, 0, 0];
  let totalBytes = 0;

  for (const f of s.files) {
    const i = Pack.classifyLocalMirrorWave(f.relativePath, f.sizeBytes);
    waves[i].push(f);
    waveBytes[i] += f.sizeBytes;
    totalBytes += f.sizeBytes;
  }

  for (const l of waves)
    l.sort(
      (a, b) =>
        extLower(a.relativePath).localeCompare(extLower(b.relativePath)) ||
        a.relativePath.localeCompare(b.relativePath),
    );
  const dirs = s.dirs.map((d) => d.relativePath);

  const prod = [...waves[0], ...waves[1]].flatMap((f) => {
    const d = f.relativePath.slice(0, Math.max(0, f.relativePath.lastIndexOf("/")));

    return d ? [d] : [];
  });

  return {
    dirs,
    symlinks: s.symlinks.map(({ relativePath, target }): C.LocalMirrorPackSymlinkEntry => ({
      relativePath,
      target,
    })),
    leafDirs: Pack.dedupeLeafDirectories(dirs),
    prodLeafDirs: Pack.dedupeLeafDirectories(prod),
    waves,
    skippedLargeFiles: s.skippedLargeFiles,
    skippedSymlinks: s.skippedSymlinks,
    totalFiles: s.files.length,
    totalBytes,
    waveBytes,
  };
}

type PackCfg = {
  readonly w: string;
  readonly limit: number;
  readonly shards: number;
  readonly filter: C.LocalMirrorFilterOverrides;
};

const buildMeta = (
  e: PackCfg,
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
  ...(s.symlinks.length && { symlinks: [...s.symlinks] }),
  ...(s.skippedSymlinks.length && { skippedSymlinks: [...s.skippedSymlinks] }),
});

const selectWave = <T>(
  wave: C.LocalMirrorPackWaveQuery,
  shard: number | undefined,
  incW0: boolean,
  p: { readonly meta: T; readonly w0: T; readonly w1: T; readonly w2: T; readonly w3: T },
): T[] =>
  ({
    all: [p.meta, p.w0, p.w1, p.w2, p.w3],
    "0": [p.meta, p.w0],
    "1": shard === 0 && incW0 ? [p.meta, p.w0, p.w1] : [p.w1],
    "2": [p.w2],
    "3": [p.w3],
  })[wave];

async function loadFiles(files: readonly Scan.ScannedWorkspaceFile[], limit: number) {
  const res = await Scan.runWithConcurrency(files, READ_CONC, async (f) => {
    const r = await Scan.readRegularFileNoFollow(f.absolutePath, limit);

    return r.kind === "ok"
      ? ({
          relativePath: f.relativePath,
          sha256: Scan.sha256Hex(r.bytes),
          executable: r.executable,
          bytes: r.bytes,
        } satisfies Pack.LocalMirrorPackFileInput)
      : null;
  });

  return res.filter((x): x is Pack.LocalMirrorPackFileInput => x !== null);
}

async function compressWave(
  files: readonly Pack.LocalMirrorPackFileInput[],
  kind: Pack.LocalMirrorPackFrameKind,
  enc: Pack.LocalMirrorPackEncoding,
  zl: number,
  ldm: boolean,
  gl: number,
) {
  if (!files.length) return [];
  const frames: Uint8Array[] = [];
  const [raw, comp]: [Pack.LocalMirrorPackFileInput[], Pack.LocalMirrorPackFileInput[]] = [[], []];

  for (const f of files)
    (Filter.isPrecompressedLocalMirrorPath(f.relativePath) ? raw : comp).push(f);

  for (const b of Scan.batchByBytes(comp, BATCH_BYTES, (f) => f.bytes.byteLength)) {
    const rec = Pack.encodeDedupFileRecords(b);
    // Clamp Zstd windowLog to batch size so decompressors don't reserve 64 MB per stream.
    const wl = Math.min(26, Math.max(17, Math.ceil(Math.log2(Math.max(1, rec.byteLength)))));
    frames.push(
      await Pack.encodePackFrameAsync(kind, enc, rec, {
        zstdLevel: zl,
        enableLdm: ldm,
        gzipLevel: gl,
        ...(ldm && { windowLog: wl }),
      }),
    );
  }

  for (const b of Scan.batchByBytes(raw, BATCH_BYTES, (f) => f.bytes.byteLength))
    frames.push(await Pack.encodePackFrameAsync(kind, E.RAW, Pack.encodeDedupFileRecords(b)));

  return frames;
}

const buildWarmPack = (e: PackCfg, snap: Snapshot, encoding: Enc, rev: number) =>
  tryIo(e.w, "compress", async () => {
    const enc = encOf(encoding);

    const pack = async (
      fs: readonly Scan.ScannedWorkspaceFile[],
      kind: Pack.LocalMirrorPackFrameKind,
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

    for (const s of Pack.shardPackFiles(snap.waves[1], e.shards)) {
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

    const metaFrame = await Pack.encodePackFrameAsync(K.META, enc, utf8.encode(encMetaJson(meta)), {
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
  const p = anyWarm(e);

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

const make = Effect.fnUntraced(function* (o?: LocalMirrorPackCacheOptions) {
  const path = yield* Path.Path;
  const fence = yield* Fence.LocalMirrorWorkspaceFence;
  const filterRes = yield* Effect.serviceOption(FilterResolver.LocalMirrorProjectFilterResolver);
  const watchSvc = yield* Effect.serviceOption(WatchSvc.WorkspaceWatchService);
  const gitObjects = yield* Effect.serviceOption(GitObjects.LocalMirrorGitObjects);
  const scope = yield* Scope.Scope;
  const dirtyRatio = o?.dirtyRebuildThresholdRatio ?? 0.05;
  const dirtyFiles = o?.dirtyRebuildThresholdFiles ?? 200;
  const defShards = o?.defaultWave1Shards ?? C.LOCAL_MIRROR_DEFAULT_WAVE1_SHARDS;
  const maxCached = o?.maxCachedWorkspaces ?? 8;
  const coldLvl = o?.coldZstdLevel ?? 1;
  const svFiles = o?.safetyValveMaxFiles ?? C.LOCAL_MIRROR_SAFETY_VALVE_MAX_FILES;
  const svBytes = o?.safetyValveMaxBytes ?? C.LOCAL_MIRROR_SAFETY_VALVE_MAX_BYTES;
  const entries = new Map<string, Entry>();
  const watchScopes = new Map<string, Scope.Closeable>();

  const scans = new Map<
    string,
    { readonly gen: number; readonly def: Deferred.Deferred<Snapshot, LocalMirrorPackCacheError> }
  >();

  const rebuilds = new Set<Deferred.Deferred<void>>();
  let seq = 0;

  const fKey = (f: C.LocalMirrorFilterOverrides) =>
    JSON.stringify([f.includeGlobs, f.excludeGlobs]);

  const cKey = (r: string, l: number, s: number, f: C.LocalMirrorFilterOverrides) =>
    `${r}\0${l}\0${s}\0${fKey(f)}`;

  const realOf = (w: string) =>
    Effect.promise(() => NodeFSP.realpath(w).catch(() => path.resolve(w)));

  const checkValve = (w: string, totalFiles: number, totalBytes: number, allowOver: boolean) => {
    const mult = allowOver ? HARD_MULT : 1;
    const maxFiles = svFiles * mult;
    const maxBytes = svBytes * mult;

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

    // Only join a scan that started after this entry's last dirty mark, so it already saw it.
    if (cur && cur.gen > e.dirtySeq) return yield* Deferred.await(cur.def);
    const def = yield* Deferred.make<Snapshot, LocalMirrorPackCacheError>();
    const gen = ++seq;
    scans.set(key, { gen, def });

    const exit = yield* Scan.scanFencedWorkspace({
      path,
      fence,
      realWorkspaceRoot: e.realRoot,
      filter: e.filter,
      maxBulkFileBytes: e.limit,
    }).pipe(
      Effect.map((r) => ({ ...toSnapshot(r), gen })),
      Effect.mapError(ioErr(e.w, "readdir")),
      Effect.exit,
    );

    if (scans.get(key)?.def === def) scans.delete(key);
    yield* Deferred.done(def, exit);

    return yield* exit;
  });

  const commit = (
    e: Entry,
    packs: readonly WarmPack[],
    gen: number,
    before: ReadonlyMap<string, { readonly seq: number }>,
  ) => {
    if (gen < e.scanGen) return;
    const folded = [...before.keys()].filter((p) => e.dirty.get(p)?.seq === before.get(p)?.seq);

    for (const p of folded) e.dirty.delete(p);

    // Folding overlay paths a warm response may have suppressed must fail pinned hydrations;
    // any other rebuild serves the same content, so the pinned revision stays valid.
    if (folded.length && e.warmPacks.size) e.revision++;

    for (const p of packs) {
      if (p.meta.revision !== e.revision) {
        p.meta = { ...p.meta, revision: e.revision };
        p.metaFrame = encodeMeta(p.meta, encOf(p.encoding), 3, 3);
      }

      e.warmPacks.set(p.encoding, p);
    }

    e.scanGen = gen;
    e.rebuildCount++;
  };

  const scheduleRebuild = Effect.fnUntraced(function* (e: Entry, encs: readonly Enc[]) {
    for (const enc of encs) e.requestedEncs.add(enc);

    if (e.rebuilding) return void (e.rebuildAgain = true);
    e.rebuilding = true;
    const done = yield* Deferred.make<void>();
    rebuilds.add(done);
    yield* Effect.gen(function* () {
      for (;;) {
        e.rebuildAgain = false;
        const before = new Map(e.dirty);
        const snap = yield* scan(e);
        yield* checkValve(e.w, snap.totalFiles, snap.totalBytes, false);
        const targets = new Set<Enc>([...e.warmPacks.keys(), ...e.requestedEncs]);

        if (!targets.size) targets.add("zstd");
        const packs = yield* Effect.forEach(targets, (enc) =>
          buildWarmPack(e, snap, enc, e.revision),
        );
        e.requestedEncs.clear();
        commit(e, packs, snap.gen, before);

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
    encoding: Enc,
    wave: C.LocalMirrorPackWaveQuery,
    shard: number | undefined,
    incW0: boolean,
  ) {
    const extraLarge: C.LocalMirrorSkippedLargeFile[] = [];
    const frames: Uint8Array[] = [];
    const suppressed = new Set<string>();

    if (!e.dirty.size) return { frames, suppressed: [...suppressed], extraLarge };
    const mods: string[] = [];
    const dels: string[] = [];
    let rebuild = false;

    for (const [rel, d] of e.dirty) {
      if (Filter.isExcludedLocalMirrorPath(rel, e.filter)) continue;
      suppressed.add(rel);
      (d.kind === "deleted" ? dels : mods).push(rel);
    }

    const loaded: Pack.LocalMirrorPackFileInput[] = [];

    for (const rel of mods) {
      const st = yield* fence
        .resolvePath({ workspaceRoot: e.w, relativePath: rel, mode: "stat" })
        .pipe(Effect.orElseSucceed(() => null));

      if (st?.isSymlink) {
        dels.push(rel);
        rebuild = true;
        continue;
      }

      const r = yield* Scan.readFencedFileBounded(fence, e.w, rel, e.limit, ioErr(e.w, "read"));

      if (r.kind === "not-found") dels.push(rel);
      else if (r.kind === "blocked") rebuild ||= r.reason === "not_regular_file";
      else if (r.kind === "too-large") {
        extraLarge.push({ relativePath: rel, sizeBytes: r.sizeBytes, mtimeMs: r.mtimeMs });
        dels.push(rel);
      } else if (r.kind === "ok") {
        const fw = Pack.classifyLocalMirrorWave(rel, r.bytes.byteLength);

        const shardOk =
          shard === undefined ||
          (fw === 1 && Pack.shardIndexForLocalMirrorPath(rel, e.shards) === shard) ||
          (shard === 0 && incW0 && fw === 0);

        if (
          (wave === "all" ||
            wave === String(fw) ||
            (wave === "1" && shardOk && (fw === 1 || (incW0 && fw === 0)))) &&
          (wave !== "1" || shardOk)
        )
          loaded.push({
            relativePath: rel,
            sha256: Scan.sha256Hex(r.bytes),
            executable: r.executable,
            bytes: r.bytes,
          });
      }
    }

    if (loaded.length)
      frames.push(
        ...(yield* tryIo(e.w, "compress", () =>
          compressWave(loaded, K.OVERLAY, encOf(encoding), coldLvl, false, 1),
        )),
      );

    if (rebuild && !e.rebuilding) yield* scheduleRebuild(e, [encoding]);
    const uniqDels = [...new Set(dels)].sort();

    const reqDels = !uniqDels.length
      ? []
      : wave === "all" || wave === "0" || (wave === "1" && (shard === undefined || shard === 0))
        ? uniqDels
        : wave === "1" && shard !== undefined
          ? uniqDels.filter((p) => Pack.shardIndexForLocalMirrorPath(p, e.shards) === shard)
          : [];

    if (reqDels.length)
      frames.push(
        Pack.encodePackFrame(K.OVERLAY_DELETES, E.RAW, utf8.encode(encDelsJson(reqDels))),
      );

    return { frames, suppressed: [...suppressed].sort(), extraLarge };
  });

  const resolveEntry = Effect.fnUntraced(function* (input: {
    readonly workspaceRoot: string;
    readonly maxBulkFileBytes?: number;
    readonly shards?: number;
    readonly filterOverrides?: C.LocalMirrorFilterOverrides;
  }) {
    const auth = yield* fence.authorizeWorkspaceRoot(input.workspaceRoot);
    const limit = Filter.clampLocalMirrorBulkFileBytes(input.maxBulkFileBytes);
    const shards = input.shards ?? defShards;

    const filter = yield* FilterResolver.resolveOptionalFilter(
      filterRes,
      input.workspaceRoot,
      input.filterOverrides,
    );

    const realRoot = auth.realWorkspaceRoot;
    const key = cKey(realRoot, limit, shards, filter);
    let e = entries.get(key);

    if (!e) {
      e = mkEntry(realRoot, input.workspaceRoot, limit, shards, filter, ++seq);
      entries.set(key, e);

      // Warm the git batch processes so a later worktree delta skips git startup.
      if (Option.isSome(gitObjects)) yield* Effect.forkIn(gitObjects.value.store(realRoot), scope);

      while (entries.size > maxCached) {
        let oldK: string | null = null;
        let oldS = Number.POSITIVE_INFINITY;

        for (const [k, v] of entries) if (v.lastAccess < oldS) [oldS, oldK] = [v.lastAccess, k];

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
          workspaceRoot: input.workspaceRoot,
          supportsZstdDictDelta: false,
          pathsOnly: true,
        })
        .pipe(Effect.provideService(Scope.Scope, wScope), Effect.option);

      if (Option.isNone(sOpt)) {
        watchScopes.delete(realRoot);
        yield* Scope.close(wScope, Exit.void).pipe(Effect.ignore);
      } else {
        yield* Stream.runForEach(sOpt.value, (m) =>
          m.type === "delta" || m.type === "invalidate"
            ? markDirty({
                workspaceRoot: input.workspaceRoot,
                paths: [m.relativePath],
                kind: m.type === "delta" ? "modified" : m.kind,
                isDirectory: m.type === "invalidate" && m.entryKind === "dir",
              })
            : m.type === "rescan_required"
              ? Effect.forEach(
                  [...entries.values()].filter((x) => x.realRoot === realRoot),
                  (x) => scheduleRebuild(x, ["zstd"]),
                  { discard: true },
                )
              : Effect.void,
        ).pipe(Effect.ignoreCause, Effect.forkIn(wScope));
      }
    }

    return e;
  });

  const warmWorkspace: Svc["warmWorkspace"] = Effect.fn("LocalMirrorPackCache.warmWorkspace")(
    function* (input) {
      const e = yield* resolveEntry(input);
      const before = new Map(e.dirty);
      const snap = yield* scan(e);
      yield* checkValve(e.w, snap.totalFiles, snap.totalBytes, input.allowOverSafetyValve === true);
      commit(
        e,
        [yield* buildWarmPack(e, snap, input.encoding ?? "zstd", e.revision)],
        snap.gen,
        before,
      );

      return toStats(e);
    },
  );

  const streamPack: Svc["streamPack"] = Effect.fn("LocalMirrorPackCache.streamPack")(
    function* (input) {
      const wave = input.wave ?? "all";
      const incW0 = input.includeWave0 === true;
      const e = yield* resolveEntry(input);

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
                  ...(ov.suppressed.length && { suppressedBasePaths: ov.suppressed }),
                },
                enc,
                coldLvl,
                1,
              )
            : warm.metaFrame;

        const w1 =
          input.shard !== undefined ? (warm.w1Shards[input.shard] ?? []) : warm.w1Shards.flat();

        const frames = [
          ...selectWave(wave, input.shard, incW0, {
            meta: [metaFrame],
            w0: [...warm.w0, W0_DONE],
            w1: [...w1, W1_DONE],
            w2: [...warm.w2, W2_DONE],
            w3: [...warm.w3],
          }).flat(),
          ...ov.frames,
          DONE_F,
        ];

        return {
          cacheStatus: "warm" as const,
          revision: e.revision,
          stream: Stream.fromIterable(frames),
        };
      }

      const rev = e.revision;
      const snap = yield* scan(e);
      yield* checkValve(e.w, snap.totalFiles, snap.totalBytes, input.allowOverSafetyValve === true);

      if (!e.rebuilding) yield* scheduleRebuild(e, [input.encoding]);
      else e.requestedEncs.add(input.encoding);
      const w1Shards = Pack.shardPackFiles(snap.waves[1], e.shards);
      const w1Est = Math.max(snap.waves[1].length ? 1 : 0, Math.round(snap.waveBytes[1] * 0.3));

      const meta = buildMeta(
        e,
        snap,
        rev,
        snap.waves.map((w) => w.length),
        w1Est,
      );

      const metaFrame = encodeMeta(meta, enc, coldLvl, 1);

      const coldWave = (
        files: readonly Scanned[],
        kind: Pack.LocalMirrorPackFrameKind,
        done?: Uint8Array,
      ) => {
        const data = Stream.fromIterable(
          Scan.batchByBytes(files, BATCH_BYTES, (f) => f.sizeBytes),
        ).pipe(
          Stream.mapEffect((b) =>
            tryIo(e.w, "compress", async () =>
              compressWave(await loadFiles(b, e.limit), kind, enc, coldLvl, false, 1),
            ),
          ),
          Stream.flatMap(Stream.fromIterable),
        );

        return done ? Stream.concat(data, Stream.succeed(done)) : data;
      };

      const parts = [
        ...selectWave(wave, input.shard, incW0, {
          meta: Stream.succeed(metaFrame),
          w0: coldWave(snap.waves[0], K.WAVE0, W0_DONE),
          w1: coldWave(
            input.shard !== undefined ? (w1Shards[input.shard] ?? []) : snap.waves[1],
            K.WAVE1,
            W1_DONE,
          ),
          w2: coldWave(snap.waves[2], K.WAVE2, W2_DONE),
          w3: coldWave(snap.waves[3], K.WAVE3),
        }),
        Stream.succeed(DONE_F),
      ];

      return {
        cacheStatus: "cold" as const,
        revision: rev,
        stream: parts.reduce((a, b) => Stream.concat(a, b)),
      };
    },
  );

  const markDirty: Svc["markDirty"] = Effect.fn("LocalMirrorPackCache.markDirty")(
    function* (input) {
      const real = yield* realOf(input.workspaceRoot);
      const kind = input.kind ?? "modified";

      for (const e of entries.values()) {
        if (e.realRoot !== real) continue;
        let changed = false;

        for (const raw of input.paths) {
          const norm = raw
            .replace(/\\/g, "/")
            .replace(/^\/+|\/+$/g, "")
            .normalize("NFC");

          if (!norm || Filter.isExcludedLocalMirrorPath(norm, e.filter)) continue;
          e.dirty.set(norm, { kind, seq: (e.dirtySeq = ++seq) });
          changed = true;
        }

        if (!changed) continue;
        e.revision++;
        const base = anyWarm(e)?.baseFileCount ?? 0;

        if (
          input.isDirectory ||
          e.dirty.size > dirtyFiles ||
          (base > 0 && e.dirty.size / base > dirtyRatio)
        )
          yield* scheduleRebuild(e, ["zstd"]);
      }
    },
  );

  const getCacheStats: Svc["getCacheStats"] = Effect.fn("LocalMirrorPackCache.getCacheStats")(
    function* (w) {
      const real = yield* realOf(w);

      for (const e of entries.values()) if (e.realRoot === real) return toStats(e);

      return null;
    },
  );

  const getWarmPackMeta: Svc["getWarmPackMeta"] = Effect.fn("LocalMirrorPackCache.getWarmPackMeta")(
    function* (w, opt) {
      const auth = yield* fence.authorizeWorkspaceRoot(w).pipe(Effect.option);

      if (Option.isNone(auth)) return null;

      const filter = yield* FilterResolver.resolveOptionalFilter(
        filterRes,
        w,
        opt?.filterOverrides,
      );

      const e = entries.get(
        cKey(
          auth.value.realWorkspaceRoot,
          Filter.clampLocalMirrorBulkFileBytes(opt?.maxBulkFileBytes),
          opt?.shards ?? defShards,
          filter,
        ),
      );

      const meta = e ? (anyWarm(e)?.meta ?? null) : null;
      const b = opt?.allowBoundedDirty;

      return !e ||
        !meta ||
        (e.dirty.size > 0 &&
          (!b ||
            e.dirty.size > 32 ||
            meta.totalFiles + e.dirty.size > b.maxFiles ||
            meta.totalBytes + e.dirty.size * e.limit > b.maxBytes))
        ? null
        : meta;
    },
  );

  const awaitPendingRebuilds: Svc["awaitPendingRebuilds"] = Effect.fn(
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
