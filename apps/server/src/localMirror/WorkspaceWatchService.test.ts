// oxlint-disable effecttsgo/node-builtin-import -- Tests real filesystem watch events, dir lifecycle, hub sharing, and ServerInternalPaths.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as C from "@t3tools/contracts/localMirror";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as WatchSvc from "./WorkspaceWatchService.ts";
import * as H from "./testHarness.ts";

const watchToQueue = (
  svc: WatchSvc.WorkspaceWatchService["Service"],
  input: WatchSvc.WorkspaceWatchInput,
) =>
  Effect.gen(function* () {
    const stream = yield* svc.watch(input);
    const q = yield* Queue.unbounded<C.LocalMirrorWatchServerMessage>();
    const f = yield* Stream.runForEach(stream, (m) => Queue.offer(q, m)).pipe(Effect.forkScoped);

    return { q, f };
  });

const runBasicWatch = (root: string) => {
  const manual = H.createManualWatcher();
  const chg = (dir: string, fileName: string) => manual.emit(dir, { kind: "change", fileName });

  return Effect.gen(function* () {
    const src = NodePath.join(root, "src");
    yield* H.wf(root, { "src/small.txt": "init", "src/large.bin": "init" });

    const { q } = yield* watchToQueue(yield* WatchSvc.WorkspaceWatchService, {
      watchId: "w1",
      workspaceRoot: root,
      paths: ["src/small.txt", "src/large.bin"],
    });

    yield* H.wf(src, { "small.txt": "hello inline" });
    chg(src, "small.txt");
    const e1 = yield* Queue.take(q);
    expect(e1.type === "delta" && Buffer.from(e1.contentBase64, "base64").toString("utf8")).toBe(
      "hello inline",
    );

    const big = new Uint8Array(C.LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES + 64).fill(0x5a);
    yield* H.wf(src, { "large.bin": big });
    chg(src, "large.bin");
    const e2 = yield* Queue.take(q);
    expect(e2.type === "invalidate" && e2.kind === "modified" && e2.sha256).toBe(H.sha256Hex(big));

    yield* Effect.promise(() => NodeFSP.unlink(NodePath.join(src, "small.txt")));
    chg(src, "small.txt");
    const e3 = yield* Queue.take(q);
    expect(e3.type === "invalidate" && e3.kind === "deleted").toBe(true);

    manual.emit(src, { kind: "overflow", reason: "watcher_overflow" });
    expect(yield* Queue.take(q)).toEqual({
      type: "rescan_required",
      watchId: "w1",
      reason: "watcher_overflow",
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(H.makeMirrorServicesLayer([root], { watcher: manual.watcher })),
  );
};

const runFullWatch = (root: string) => {
  const stateBase = NodePath.join(root, ".t3-state");
  const manual = H.createManualWatcher();
  const chg = (dir: string, fileName: string) => manual.emit(dir, { kind: "change", fileName });

  return Effect.gen(function* () {
    const cfg = yield* ServerConfig.ServerConfig;
    const svc = yield* WatchSvc.WorkspaceWatchService;
    const src = NodePath.join(root, "src");
    yield* H.wf(root, { "src/index.ts": "v0", "node_modules/.keep": "", ".git/.keep": "" });
    yield* H.wf(cfg.secretsDir, { "s.key": "secret" });
    const full = yield* watchToQueue(svc, { watchId: "w-full", workspaceRoot: root });
    const afterFirst = manual.getWatchCount();

    const light = yield* watchToQueue(svc, {
      watchId: "w-light",
      workspaceRoot: root,
      pathsOnly: true,
    });

    expect(manual.getWatchCount()).toBe(afterFirst);
    expect(manual.listeners.has(src)).toBe(true);
    expect(manual.listeners.has(NodePath.join(root, "node_modules"))).toBe(false);
    expect(manual.listeners.has(NodePath.join(root, ".git"))).toBe(false);
    expect(manual.listeners.has(cfg.secretsDir)).toBe(false);

    chg(src, "index.ts.swp");
    yield* H.wf(src, { "index.ts": "v1" });
    chg(src, "index.ts");
    const fullMsg = yield* Queue.take(full.q);
    expect(fullMsg.type === "delta" && fullMsg.relativePath).toBe("src/index.ts");
    expect(yield* Queue.take(light.q)).toEqual({
      type: "invalidate",
      watchId: "w-light",
      relativePath: "src/index.ts",
      kind: "modified",
      entryKind: "file",
    });

    const subDir = NodePath.join(src, "sub");
    yield* H.wf(subDir, { "preexisting.ts": "born-with-dir" });
    chg(src, "sub");
    const seen = new Set<string>();

    for (const m of [yield* Queue.take(full.q), yield* Queue.take(full.q)])
      if (m.type === "delta" || m.type === "invalidate") seen.add(m.relativePath);
    expect(seen.has("src/sub")).toBe(true);
    expect(seen.has("src/sub/preexisting.ts")).toBe(true);
    expect(manual.listeners.has(subDir)).toBe(true);

    yield* Effect.promise(() => NodeFSP.rm(subDir, { recursive: true, force: true }));
    chg(src, "sub");
    const delMsg = yield* Queue.take(full.q);
    expect(delMsg.type === "invalidate" && delMsg.kind === "deleted" && delMsg.relativePath).toBe(
      "src/sub",
    );
    expect(manual.listeners.has(subDir)).toBe(false);

    yield* Effect.promise(() => NodeFSP.mkdir(subDir, { recursive: true }));
    chg(src, "sub");
    const recreated = yield* Queue.take(full.q);
    expect(recreated.type === "invalidate" && recreated.relativePath).toBe("src/sub");
    expect(manual.listeners.has(subDir)).toBe(true);

    yield* H.wf(subDir, { "after.ts": "reborn" });
    chg(subDir, "after.ts");
    const afterMsg = yield* Queue.take(full.q);
    expect(afterMsg.type === "delta" && afterMsg.relativePath).toBe("src/sub/after.ts");
    yield* Fiber.interrupt(full.f);
    yield* Fiber.interrupt(light.f);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      H.makeMirrorServicesLayer([root], { watcher: manual.watcher, configBaseDir: stateBase }),
    ),
  );
};

describe("WorkspaceWatchService", () => {
  it.live(
    "emits inline delta (<=64KB), metadata invalidate (>64KB), delete, and overflow rescan_required",
    () => H.withTempDir("wino-ws-watch-", runBasicWatch),
  );
  it.live(
    "prunes/re-watches recreated dirs & emits pre-existing files (H5), shares OS handles & pathsOnly (M10), and excludes ServerInternalPaths (C1)",
    () => H.withTempDir("wino-ws-full-", runFullWatch),
  );
});
