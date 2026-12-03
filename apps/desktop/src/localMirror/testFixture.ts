// @effect-diagnostics globalFetch:off globalDate:off nodeBuiltinImport:off -- Shared in-memory mock remote server and test harness for Local Mirror unit tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as C from "@t3tools/contracts";
import * as Dict from "@t3tools/shared/localMirrorDictDelta";
import * as Filter from "@t3tools/shared/localMirrorFilter";
import * as Pack from "@t3tools/shared/localMirrorPack";
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import type { WorkspaceWatchEvent, WorkspaceWatcher } from "@t3tools/shared/localMirrorWatcher";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  createLocalMirrorSingleFileEngine,
  type LocalMirrorSingleFileEngineOptions,
} from "./LocalMirrorSingleFileEngine.ts";
import {
  createLocalMirrorWorkspaceEngine,
  type LocalMirrorWorkspaceEngineOptions,
} from "./LocalMirrorWorkspaceEngine.ts";
import * as S from "./localMirrorShared.ts";

const enc = new TextEncoder();

const [decManifest, decSub] = [
  Schema.decodeUnknownOption(Schema.fromJsonString(C.LocalMirrorManifestRequestSchema)),
  Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Struct({ watchId: Schema.optional(Schema.String) })),
  ),
];

export const toBytes = (v: string | Uint8Array): Uint8Array =>
  Predicate.isString(v) ? enc.encode(v) : v;

export const readTxt = (root: string, rel = "") =>
  NodeFSP.readFile(rel ? NodePath.join(root, rel) : root, "utf8");

export const writeTxt = async (root: string, rel: string, text: string) => {
  const abs = NodePath.join(root, rel);
  await S.mkdirp(NodePath.dirname(abs));
  await NodeFSP.writeFile(abs, text);
};

export async function withTempCacheRoot<T>(prefix: string, fn: (dir: string) => Promise<T>) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));

  try {
    return await fn(dir);
  } finally {
    await S.rmQuiet(dir);
  }
}

const fileSnap = (content: string | Uint8Array): LocalMirrorEntrySnapshot => {
  const b = toBytes(content);

  return {
    kind: "file",
    sha256: S.sha256Hex(b),
    executable: false,
    sizeBytes: b.byteLength,
    mtimeMs: 1,
  };
};

export const ancJson = (files: Record<string, string>) =>
  JSON.stringify({
    version: 1,
    entries: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, fileSnap(v)])),
  });

export async function writeTree(root: string, files: Record<string, string>) {
  await S.mkdirp(root);
  const anc = new Map<string, LocalMirrorEntrySnapshot>();

  for (const [rel, content] of Object.entries(files)) {
    await writeTxt(root, rel, content);
    anc.set(rel, fileSnap(content));
  }

  return anc;
}

interface PackFileSpec {
  readonly path: string;
  readonly content: string | Uint8Array;
  readonly executable?: boolean;
  readonly wave?: 0 | 1 | 2 | 3;
}

interface MockPackSpec {
  readonly files?: readonly PackFileSpec[];
  readonly symlinks?: readonly C.LocalMirrorPackSymlinkEntry[];
  readonly skippedLargeFiles?: readonly C.LocalMirrorSkippedLargeFile[];
  readonly revision?: number;
  readonly suppressedBasePaths?: readonly string[];
  readonly overlayFiles?: readonly PackFileSpec[];
  readonly wave1Shards?: number;
  readonly waveCounts?: readonly [number, number, number, number];
  readonly includeMeta?: boolean;
  readonly envId?: C.EnvironmentId;
}

export function buildPackResponse(spec: MockPackSpec) {
  const { LOCAL_MIRROR_PACK_FRAME_KIND: K, LOCAL_MIRROR_PACK_ENCODING: E } = Pack;
  const files = spec.files ?? [];
  const frames: Uint8Array[] = [];

  const toRec = (f: PackFileSpec) => {
    const bytes = toBytes(f.content);

    return {
      relativePath: f.path,
      bytes,
      sha256: S.sha256Hex(bytes),
      executable: f.executable ?? false,
    };
  };

  if (spec.includeMeta !== false)
    frames.push(
      Pack.encodePackFrame(
        K.META,
        E.RAW,
        enc.encode(
          JSON.stringify({
            workspaceRoot: "/r/repo",
            totalFiles: files.length,
            totalBytes: files.reduce((s, f) => s + toBytes(f.content).byteLength, 0),
            dirs: [],
            skippedLargeFiles: spec.skippedLargeFiles ?? [],
            ...spec,
          }),
        ),
      ),
    );
  const wk = [K.WAVE0, K.WAVE1, K.WAVE2, K.WAVE3] as const;

  for (const w of [0, 1, 2, 3] as const) {
    const recs = files.flatMap((f) => ((f.wave ?? 0) === w ? [toRec(f)] : []));

    if (recs.length)
      frames.push(Pack.encodePackFrame(wk[w], E.ZSTD, Pack.encodeDedupFileRecords(recs)));
  }

  if (spec.overlayFiles?.length)
    frames.push(
      Pack.encodePackFrame(
        K.OVERLAY,
        E.ZSTD,
        Pack.encodeDedupFileRecords(spec.overlayFiles.map(toRec)),
      ),
    );
  frames.push(Pack.encodePackFrame(K.DONE, E.RAW, new Uint8Array(0)));
  const headers = new Headers({ "Content-Type": "application/octet-stream" });

  if (spec.revision !== undefined)
    headers.set(C.LOCAL_MIRROR_PACK_REVISION_HEADER, String(spec.revision));

  if (spec.envId) headers.set(C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER, spec.envId);

  return new Response(new Uint8Array(Buffer.concat(frames)), { status: 200, headers });
}

export const buildWorktreeDeltaResponse = (input: {
  readonly targetCommitSha?: string;
  readonly records: readonly Dict.LocalMirrorWorktreeDeltaRecord[];
}) => {
  const FK = Dict.LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND;

  return new Response(
    Buffer.concat([
      Dict.encodeWorktreeDeltaFrame(
        FK.META,
        enc.encode(
          JSON.stringify({
            workspaceRoot: "/r/repo",
            deltaCount: input.records.length,
            dirs: [],
            skippedLargeFiles: [],
            targetCommitSha: input.targetCommitSha,
          }),
        ),
      ),
      Dict.encodeWorktreeDeltaFrame(FK.RECORDS, Dict.encodeWorktreeDeltaRecords(input.records)),
      Dict.encodeWorktreeDeltaFrame(FK.DONE, new Uint8Array(0)),
    ]),
    { status: 200, headers: { "Content-Type": "application/octet-stream" } },
  );
};

interface FakeWs extends S.LocalMirrorWebSocketLike {
  readonly sent: string[];
  readonly emitMessage: (d: string | C.LocalMirrorWatchServerMessage) => void;
  readonly emitClose: (code?: number) => void;
}

interface MockRemoteState {
  force403: boolean;
  safetyValve?: C.LocalMirrorSafetyValveSummary | undefined;
  appliedFilter?: C.LocalMirrorFilterOverrides | undefined;
  lastManifestReq: C.LocalMirrorManifestRequest | null;
  onSocket?: ((ws: FakeWs, count: number) => void) | undefined;
  onRequest?:
    | ((m: string, u: URL, i?: RequestInit) => Promise<Response | null> | Response | null)
    | undefined;
}

export function createMockRemote(envId: C.EnvironmentId) {
  const files = new Map<string, { bytes: Uint8Array; executable: boolean }>();
  const symlinks = new Map<string, string>();
  const skippedLargeFiles = new Map<string, C.LocalMirrorSkippedLargeFile>();
  const sockets: FakeWs[] = [];
  const counts = { pack: 0, get: 0, put: 0, delete: 0 };
  let ticket = 0;

  const state: MockRemoteState = { force403: false, lastManifestReq: null };

  const hdrs = (extra?: Record<string, string>) =>
    new Headers({
      [C.LOCAL_MIRROR_WRITABLE_HEADER]: "1",
      [C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER]: envId,
      ...extra,
    });

  const json = <T>(body: T, status = 200, extra?: Record<string, string>) =>
    new Response(JSON.stringify(body), {
      status,
      headers: hdrs({ "Content-Type": "application/json", ...extra }),
    });

  const setFile = (rel: string, content: string | Uint8Array, executable = false) => {
    const bytes = toBytes(content);
    files.set(rel, { bytes, executable });

    return S.sha256Hex(bytes);
  };

  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(Predicate.isString(input) ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const custom = state.onRequest ? await state.onRequest(method, url, init) : null;

    if (custom) return custom;

    if (url.pathname === C.LOCAL_MIRROR_MANIFEST_ROUTE && method === "POST") {
      const body = Option.getOrNull(decManifest(String(init?.body ?? "{}")));
      state.lastManifestReq = body;

      const rf = body?.filterOverrides
        ? Filter.normalizeLocalMirrorFilterOverrides(body.filterOverrides)
        : state.appliedFilter;

      let totalBytes = 0;

      const entries: C.LocalMirrorManifestEntry[] = [
        ...[...files].flatMap(([rel, f]) =>
          Filter.isExcludedLocalMirrorPath(rel, rf)
            ? []
            : ((totalBytes += f.bytes.byteLength),
              [
                {
                  kind: "file" as const,
                  relativePath: rel,
                  sha256: S.sha256Hex(f.bytes),
                  executable: f.executable,
                  sizeBytes: f.bytes.byteLength,
                  mtimeMs: 1,
                },
              ]),
        ),
        ...[...symlinks].map(([rel, target]) => ({
          kind: "symlink" as const,
          relativePath: rel,
          target,
          mtimeMs: 1,
        })),
      ];

      return json({
        workspaceRoot: body?.workspaceRoot ?? "/r/repo",
        entries: body?.summaryOnly ? [] : entries,
        skippedLargeFiles: [...skippedLargeFiles.values()],
        totalFiles: files.size,
        totalBytes,
        appliedFilter: rf,
        safetyValve: state.safetyValve,
      });
    }

    if (url.pathname === C.LOCAL_MIRROR_PACK_ROUTE && method === "GET") {
      counts.pack += 1;

      const resp = buildPackResponse({
        envId,
        files: [...files].map(([path, f]) => ({
          path,
          content: f.bytes,
          executable: f.executable,
        })),
        symlinks: [...symlinks].map(([relativePath, target]) => ({ relativePath, target })),
        skippedLargeFiles: [...skippedLargeFiles.values()],
      });

      resp.headers.set(C.LOCAL_MIRROR_WRITABLE_HEADER, "1");

      return resp;
    }

    if (url.pathname === C.LOCAL_MIRROR_FILE_ROUTE) {
      const rel = url.searchParams.get("relativePath") ?? "";
      const h = new Headers(init?.headers);

      if (method === "GET") {
        counts.get += 1;

        const entry =
          files.get(rel) ??
          [...files].find(([k]) => k.normalize("NFC") === rel.normalize("NFC"))?.[1];

        return entry
          ? new Response(Buffer.from(entry.bytes), {
              status: 200,
              headers: hdrs({
                [C.LOCAL_MIRROR_SHA256_HEADER]: S.sha256Hex(entry.bytes),
                [C.LOCAL_MIRROR_EXECUTABLE_HEADER]: entry.executable ? "1" : "0",
              }),
            })
          : new Response("not found", { status: 404, headers: hdrs() });
      }

      if (state.force403) return json({ requiredScope: "filesystem:write" }, 403);
      const cur = files.get(rel);
      const curSha = cur ? S.sha256Hex(cur.bytes) : C.LOCAL_MIRROR_IF_MATCH_NONE;

      if (method === "PUT") {
        counts.put += 1;

        if ((h.get("If-Match") ?? "") !== curSha) return json({ currentSha256: curSha }, 409);

        const bytes =
          init?.body instanceof Uint8Array
            ? new Uint8Array(init.body)
            : new Uint8Array(await new Response(init?.body ?? null).arrayBuffer());

        const sha = setFile(rel, bytes, h.get(C.LOCAL_MIRROR_EXECUTABLE_HEADER) === "1");

        return json({ sha256: sha }, 200, { [C.LOCAL_MIRROR_SHA256_HEADER]: sha });
      }

      if (method === "DELETE") {
        counts.delete += 1;

        if (!cur) return new Response(null, { status: 404, headers: hdrs() });

        if ((h.get("If-Match") ?? "") !== curSha) return json({ currentSha256: curSha }, 409);
        files.delete(rel);

        return new Response(null, { status: 204, headers: hdrs() });
      }
    }

    if (url.pathname === C.LOCAL_MIRROR_OPS_ROUTE && method === "POST")
      return state.force403 ? json({ requiredScope: "filesystem:write" }, 403) : json({ ok: true });

    return new Response("not found", { status: 404, headers: hdrs() });
  };

  const broadcastWs = (msg: C.LocalMirrorWatchServerMessage) => {
    for (const s of sockets) if (s.readyState === 1) s.emitMessage(msg);
  };

  const watchId = () =>
    (sockets.at(-1)?.sent ?? []).map((s) => Option.getOrNull(decSub(s))?.watchId).find(Boolean) ??
    "";

  return {
    files,
    symlinks,
    skippedLargeFiles,
    sockets,
    counts,
    state,
    setFile,
    fetchFn,
    text: (rel: string) => Buffer.from(files.get(rel)!.bytes).toString(),
    requestAccess: async (
      req: S.LocalMirrorAccessRequest,
    ): Promise<C.DesktopLocalMirrorAccessCredentials | null> => ({
      environmentId: req.environmentId,
      httpBaseUrl: "https://remote.test",
      ticket: `t-${++ticket}`,
      expiresAtMillis: Date.now() + 300_000,
      readOnly: false,
    }),
    createWebSocket: (): S.LocalMirrorWebSocketLike => {
      const hs = new Map<string, Set<(e: S.LocalMirrorWebSocketEvent) => void>>();
      const sent: string[] = [];
      let readyState = 1;

      const fire = (t: string, e: S.LocalMirrorWebSocketEvent) => {
        for (const fn of hs.get(t) ?? []) fn(e);
      };

      const emitClose = (code = 1006) => ((readyState = 3), fire("close", { code }));

      const ws: FakeWs = {
        sent,
        get readyState() {
          return readyState;
        },
        addEventListener: (t, fn) => void (hs.get(t) ?? (hs.set(t, new Set()), hs.get(t)!)).add(fn),
        send: (d) => void sent.push(d),
        close: () => void (readyState !== 3 && emitClose(1000)),
        emitMessage: (d) =>
          fire("message", { data: Predicate.isString(d) ? d : JSON.stringify(d) }),
        emitClose,
      };

      sockets.push(ws);
      state.onSocket?.(ws, sockets.length);

      return ws;
    },
    watchId,
    broadcastWs,
    emitRawDelta: (rel: string, expected: string, payload = expected) =>
      broadcastWs({
        type: "delta",
        watchId: watchId(),
        relativePath: rel,
        encoding: "raw",
        contentBase64: Buffer.from(payload).toString("base64"),
        sha256: S.sha256Hex(toBytes(expected)),
        sizeBytes: expected.length,
        executable: false,
        mtimeMs: 1_000,
      }),
  };
}

type MockRemote = ReturnType<typeof createMockRemote>;

const baseOpts = (cacheRoot: string, r: MockRemote) => {
  const map = new Map<string, Set<(e: WorkspaceWatchEvent) => void>>();

  const emitEv = (dir: string, ev: WorkspaceWatchEvent) => {
    for (const cb of map.get(dir) ?? []) cb(ev);
  };

  const watcher: WorkspaceWatcher = {
    watchDirectory: (dir, cb) => {
      const set = map.get(dir) ?? new Set();
      map.set(dir, set);
      set.add(cb);

      return { close: () => void (set.delete(cb), !set.size && map.delete(dir)) };
    },
  };

  return {
    manual: {
      emit: (dir: string, fileName: string) => emitEv(dir, { kind: "change", fileName }),
      emitOverflow: (dir: string) => emitEv(dir, { kind: "overflow", reason: "watcher_overflow" }),
    },
    opts: {
      cacheRoot,
      fetchFn: r.fetchFn,
      requestAccess: r.requestAccess,
      createWebSocket: r.createWebSocket,
      watcher,
    },
  };
};

export const makeWsEngine = (
  cacheRoot: string,
  r: MockRemote,
  extra?: Partial<LocalMirrorWorkspaceEngineOptions>,
) => {
  const { manual, opts } = baseOpts(cacheRoot, r);

  return { manual, engine: createLocalMirrorWorkspaceEngine({ ...opts, ...extra }) };
};

export const makeSfEngine = (
  cacheRoot: string,
  r: MockRemote,
  extra?: Partial<LocalMirrorSingleFileEngineOptions>,
) => {
  const { manual, opts } = baseOpts(cacheRoot, r);

  return { manual, engine: createLocalMirrorSingleFileEngine({ ...opts, ...extra }) };
};
