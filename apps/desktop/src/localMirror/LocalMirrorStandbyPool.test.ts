// @effect-diagnostics nodeBuiltinImport:off -- Tests LocalMirrorStandbyPool CoW cloning, budget guard, delta patching, and atomic rename on real temp directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  LOCAL_MIRROR_WORKTREE_DELTA_ROUTE,
  type LocalMirrorWorktreeDeltaMeta,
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
import type { LocalMirrorEntrySnapshot } from "@t3tools/shared/localMirrorReconcile";
import { describe, expect, it } from "vite-plus/test";

import { ensureLocalMirrorCacheDirectories } from "./LocalMirrorCacheLayout.ts";
import { createLocalMirrorStandbyPool, resolveStandbySlotPath } from "./LocalMirrorStandbyPool.ts";

function sha256Hex(bytes: Uint8Array | string): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

async function buildMockDeltaResponse(
  meta: LocalMirrorWorktreeDeltaMeta,
  records: readonly LocalMirrorWorktreeDeltaRecord[],
): Promise<Response> {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));

  const payload = Buffer.concat([
    Buffer.from(
      encodeWorktreeDeltaFrame(LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.META, metaBytes, {
        compress: true,
      }),
    ),
    ...(records.length > 0
      ? [
          Buffer.from(
            encodeWorktreeDeltaFrame(
              LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.RECORDS,
              encodeWorktreeDeltaRecords(records),
            ),
          ),
        ]
      : []),
    Buffer.from(
      encodeWorktreeDeltaFrame(LOCAL_MIRROR_WORKTREE_DELTA_FRAME_KIND.DONE, new Uint8Array(0)),
    ),
  ]);

  return new Response(payload, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "identity",
    },
  });
}

describe("LocalMirrorStandbyPool", () => {
  it("patches a pre-cloned Standby CoW slot with Zstd dict deltas, atomically renames into place, and replenishes asynchronously", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-standby-hit-"));

    try {
      const cacheRoot = NodePath.join(tmpRoot, "cache");
      await ensureLocalMirrorCacheDirectories(cacheRoot, "linux");

      const baseMirrorDir = NodePath.join(cacheRoot, "m", "env-1", "main");
      await NodeFSP.mkdir(NodePath.join(baseMirrorDir, "src"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(baseMirrorDir, "assets"), { recursive: true });

      const baseText = `${Array.from({ length: 200 }, (_, i) => `export const m_${i} = "${sha256Hex(`m-${i}`)}";`).join("\n")}\n`;
      const baseBytes = new TextEncoder().encode(baseText);
      const baseBinary = new Uint8Array(4096);

      for (let i = 0; i < baseBinary.length; i++) baseBinary[i] = (i * 19 + 3) & 0xff;

      await NodeFSP.writeFile(NodePath.join(baseMirrorDir, "src", "app.ts"), baseBytes);
      await NodeFSP.writeFile(NodePath.join(baseMirrorDir, "src", "old.ts"), "delete me\n");
      await NodeFSP.writeFile(NodePath.join(baseMirrorDir, "assets", "blob.bin"), baseBinary);

      const baseAncestor = new Map<string, LocalMirrorEntrySnapshot>([
        [
          "src/app.ts",
          {
            kind: "file",
            sha256: sha256Hex(baseBytes),
            executable: false,
            sizeBytes: baseBytes.byteLength,
            mtimeMs: 100,
          },
        ],
        [
          "src/old.ts",
          {
            kind: "file",
            sha256: sha256Hex("delete me\n"),
            executable: false,
            sizeBytes: 10,
            mtimeMs: 100,
          },
        ],
        [
          "assets/blob.bin",
          {
            kind: "file",
            sha256: sha256Hex(baseBinary),
            executable: false,
            sizeBytes: baseBinary.byteLength,
            mtimeMs: 100,
          },
        ],
      ]);

      const nextText = baseText.replace("m_80 =", "m_80 = /* WORKTREE */");
      const nextBytes = new TextEncoder().encode(nextText);
      const nextBinary = new Uint8Array(baseBinary);
      nextBinary[512] = 0xab;
      nextBinary[513] = 0xcd;
      const addedBytes = new TextEncoder().encode("export const added = 42;\n");

      const cloneCalls: Array<{ readonly src: string; readonly dst: string }> = [];

      const pool = createLocalMirrorStandbyPool({
        cacheRoot,
        platform: "linux",
        probeCowSupport: async () => true,
        cloneFileFn: async (src, dst) => {
          cloneCalls.push({ src, dst });
          await NodeFSP.copyFile(src, dst);
        },
      });

      const envId = EnvironmentId.make("env-1");

      const warmed = await pool.warmStandby({
        projectId: "proj-alpha",
        environmentId: envId,
        sourceWorkspaceRoot: "/srv/repo",
        sourceLocalPath: baseMirrorDir,
        baseCommitSha: "a".repeat(40),
        baseManifestRev: 2,
        ancestor: baseAncestor,
      });

      expect(warmed).toBe(true);
      expect(await pool.hasStandby("proj-alpha")).toBe(true);
      const slotPath = resolveStandbySlotPath(cacheRoot, "proj-alpha");
      expect(slotPath).toContain(`${NodePath.sep}.meta${NodePath.sep}.standby-`);

      const cloneCountBeforeHit = cloneCalls.length;
      const targetLocalPath = NodePath.join(cacheRoot, "m", "env-1", "wt-feature");
      const targetAncestor = new Map<string, LocalMirrorEntrySnapshot>();

      const deltaResponse = await buildMockDeltaResponse(
        {
          workspaceRoot: "/srv/repo-wt-feature",
          baseWorkspaceRoot: "/srv/repo",
          baseCommitSha: "a".repeat(40),
          targetCommitSha: "b".repeat(40),
          deltaCount: 4,
          skippedLargeFiles: [],
          dirs: ["src", "assets"],
        },
        [
          {
            op: LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD,
            relativePath: "src/app.ts",
            sha256: sha256Hex(nextBytes),
            baseSha256: sha256Hex(baseBytes),
            executable: false,
            payload: await compressZstdWithDictionary(nextBytes, baseBytes),
          },
          {
            op: LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD,
            relativePath: "assets/blob.bin",
            sha256: sha256Hex(nextBinary),
            baseSha256: sha256Hex(baseBinary),
            executable: false,
            payload: await compressZstdWithDictionary(nextBinary, baseBinary),
          },
          {
            op: LOCAL_MIRROR_DELTA_OP.FULL_ZSTD,
            relativePath: "src/added.ts",
            sha256: sha256Hex(addedBytes),
            executable: true,
            payload: await compressZstd(addedBytes),
          },
          {
            op: LOCAL_MIRROR_DELTA_OP.DELETE,
            relativePath: "src/old.ts",
            sha256: "0".repeat(64),
            executable: false,
            payload: new Uint8Array(0),
          },
        ],
      );

      let requestedPath = "";

      const hydrated = await pool.hydrateWorktree({
        projectId: "proj-alpha",
        environmentId: envId,
        workspaceRoot: "/srv/repo-wt-feature",
        targetLocalPath,
        ancestor: targetAncestor,
        fetchDelta: async (req) => {
          requestedPath = LOCAL_MIRROR_WORKTREE_DELTA_ROUTE;
          expect(req.baseCommitSha).toBe("a".repeat(40));
          expect(req.baseManifestRev).toBe(2);

          return deltaResponse;
        },
      });

      expect(requestedPath).toBe(LOCAL_MIRROR_WORKTREE_DELTA_ROUTE);
      expect(hydrated.ok).toBe(true);

      if (hydrated.ok) {
        expect(hydrated.hydrationSource).toBe("standby-hit");
        expect(hydrated.appliedDeltas).toBe(4);
      }

      // Standby hit must NOT clone during the critical path before rename!
      expect(cloneCalls.length).toBe(cloneCountBeforeHit);

      // Verify exact byte-for-byte patched files at targetLocalPath and untouched baseMirrorDir!
      expect(await NodeFSP.readFile(NodePath.join(targetLocalPath, "src", "app.ts"), "utf8")).toBe(
        nextText,
      );
      expect(
        Buffer.compare(
          await NodeFSP.readFile(NodePath.join(targetLocalPath, "assets", "blob.bin")),
          Buffer.from(nextBinary),
        ),
      ).toBe(0);
      expect(
        await NodeFSP.readFile(NodePath.join(targetLocalPath, "src", "added.ts"), "utf8"),
      ).toBe("export const added = 42;\n");
      await expect(
        NodeFSP.access(NodePath.join(targetLocalPath, "src", "old.ts")),
      ).rejects.toThrow();

      // Base mirror remained untouched
      expect(await NodeFSP.readFile(NodePath.join(baseMirrorDir, "src", "app.ts"), "utf8")).toBe(
        baseText,
      );

      // Async replenishment recreates the standby slot automatically!
      await pool.awaitPendingReplenishments();
      expect(await pool.hasStandby("proj-alpha")).toBe(true);
      expect(cloneCalls.length).toBeGreaterThan(cloneCountBeforeHit);
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("overlaps local CoW cloning with the 1-RTT worktree-delta fetch in parallel on a standby miss", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-standby-miss-"));

    try {
      const cacheRoot = NodePath.join(tmpRoot, "cache");
      await ensureLocalMirrorCacheDirectories(cacheRoot, "linux");

      const siblingDir = NodePath.join(cacheRoot, "m", "env-1", "main");
      await NodeFSP.mkdir(NodePath.join(siblingDir, "src"), { recursive: true });
      const baseBytes = new TextEncoder().encode("export const x = 1;\n".repeat(40));

      const nextBytes = new TextEncoder().encode(
        `${"export const x = 1;\n".repeat(20)}export const x = 2;\n${"export const x = 1;\n".repeat(20)}`,
      );

      await NodeFSP.writeFile(NodePath.join(siblingDir, "src", "index.ts"), baseBytes);

      const siblingAncestor = new Map<string, LocalMirrorEntrySnapshot>([
        [
          "src/index.ts",
          {
            kind: "file",
            sha256: sha256Hex(baseBytes),
            executable: false,
            sizeBytes: baseBytes.byteLength,
            mtimeMs: 100,
          },
        ],
      ]);

      // Use deterministic rendezvous barriers to prove clone and fetch overlap concurrently!
      let resolveCloneEntered!: () => void;

      const cloneEntered = new Promise<void>((r) => {
        resolveCloneEntered = r;
      });

      let resolveFetchEntered!: () => void;

      const fetchEntered = new Promise<void>((r) => {
        resolveFetchEntered = r;
      });

      let releaseBoth!: () => void;

      const bothEntered = new Promise<void>((r) => {
        releaseBoth = r;
      });

      void Promise.all([cloneEntered, fetchEntered]).then(() => releaseBoth());

      let overlappedCloneUsed = false;

      const pool = createLocalMirrorStandbyPool({
        cacheRoot,
        platform: "linux",
        probeCowSupport: async () => true,
        cloneFileFn: async (src, dst) => {
          if (!overlappedCloneUsed) {
            overlappedCloneUsed = true;
            resolveCloneEntered();
            await bothEntered;
          }

          await NodeFSP.copyFile(src, dst);
        },
      });

      const targetLocalPath = NodePath.join(cacheRoot, "m", "env-1", "wt-miss");
      const targetAncestor = new Map<string, LocalMirrorEntrySnapshot>();

      const deltaResp = await buildMockDeltaResponse(
        {
          workspaceRoot: "/srv/repo-wt-miss",
          baseWorkspaceRoot: "/srv/repo",
          deltaCount: 1,
          skippedLargeFiles: [],
          dirs: ["src"],
        },
        [
          {
            op: LOCAL_MIRROR_DELTA_OP.DICT_DELTA_ZSTD,
            relativePath: "src/index.ts",
            sha256: sha256Hex(nextBytes),
            baseSha256: sha256Hex(baseBytes),
            executable: false,
            payload: await compressZstdWithDictionary(nextBytes, baseBytes),
          },
        ],
      );

      const hydrated = await pool.hydrateWorktree({
        projectId: "proj-beta",
        environmentId: EnvironmentId.make("env-1"),
        workspaceRoot: "/srv/repo-wt-miss",
        targetLocalPath,
        ancestor: targetAncestor,
        fallbackSibling: {
          workspaceRoot: "/srv/repo",
          localPath: siblingDir,
          ancestor: siblingAncestor,
        },
        fetchDelta: async () => {
          resolveFetchEntered();
          await bothEntered;

          return deltaResp;
        },
      });

      expect(hydrated.ok).toBe(true);

      if (hydrated.ok) {
        expect(hydrated.hydrationSource).toBe("standby-miss-cow");
      }

      expect(
        Buffer.compare(
          await NodeFSP.readFile(NodePath.join(targetLocalPath, "src", "index.ts")),
          Buffer.from(nextBytes),
        ),
      ).toBe(0);

      await pool.awaitPendingReplenishments();
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("caps standby slots to the 2 most-active projects and enforces the non-CoW disk budget guard", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wino-standby-cap-"));

    try {
      const cacheRoot = NodePath.join(tmpRoot, "cache");
      await ensureLocalMirrorCacheDirectories(cacheRoot, "linux");
      const envId = EnvironmentId.make("env-1");

      const makeMirror = async (name: string, payloadBytes: number) => {
        const dir = NodePath.join(cacheRoot, "m", "env-1", name);
        await NodeFSP.mkdir(dir, { recursive: true });
        const buf = new Uint8Array(payloadBytes).fill(0x42);
        await NodeFSP.writeFile(NodePath.join(dir, "file.bin"), buf);

        return {
          dir,
          ancestor: new Map<string, LocalMirrorEntrySnapshot>([
            [
              "file.bin",
              {
                kind: "file",
                sha256: sha256Hex(buf),
                executable: false,
                sizeBytes: buf.byteLength,
                mtimeMs: 100,
              },
            ],
          ]),
        };
      };

      // 1. Cap at 2 most-active projects on a CoW filesystem
      const p1 = await makeMirror("p1", 1024);
      const p2 = await makeMirror("p2", 1024);
      const p3 = await makeMirror("p3", 1024);

      let tick = 1000;

      const cowPool = createLocalMirrorStandbyPool({
        cacheRoot,
        platform: "linux",
        maxStandbyProjects: 2,
        nowFn: () => (tick += 100),
        probeCowSupport: async () => true,
      });

      await cowPool.warmStandby({
        projectId: "proj-1",
        environmentId: envId,
        sourceWorkspaceRoot: "/srv/p1",
        sourceLocalPath: p1.dir,
        ancestor: p1.ancestor,
      });
      await cowPool.warmStandby({
        projectId: "proj-2",
        environmentId: envId,
        sourceWorkspaceRoot: "/srv/p2",
        sourceLocalPath: p2.dir,
        ancestor: p2.ancestor,
      });
      // Boost proj-1 activity so proj-2 is the least-active when proj-3 warms
      cowPool.recordProjectActivity("proj-1");

      await cowPool.warmStandby({
        projectId: "proj-3",
        environmentId: envId,
        sourceWorkspaceRoot: "/srv/p3",
        sourceLocalPath: p3.dir,
        ancestor: p3.ancestor,
      });

      expect(await cowPool.hasStandby("proj-1")).toBe(true);
      expect(await cowPool.hasStandby("proj-2")).toBe(false);
      expect(await cowPool.hasStandby("proj-3")).toBe(true);

      // 2. Non-CoW disk budget guard skips pre-cloning when mirror exceeds budget
      const bigMirror = await makeMirror("big", 4096);

      const nonCowPool = createLocalMirrorStandbyPool({
        cacheRoot: NodePath.join(tmpRoot, "cache-noncow"),
        platform: "linux",
        maxNonCowStandbyBytes: 2048,
        probeCowSupport: async () => false,
      });

      await ensureLocalMirrorCacheDirectories(NodePath.join(tmpRoot, "cache-noncow"), "linux");

      const warmedBig = await nonCowPool.warmStandby({
        projectId: "proj-big",
        environmentId: envId,
        sourceWorkspaceRoot: "/srv/big",
        sourceLocalPath: bigMirror.dir,
        ancestor: bigMirror.ancestor,
      });

      expect(warmedBig).toBe(false);
      expect(await nonCowPool.hasStandby("proj-big")).toBe(false);
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
