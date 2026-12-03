// @effect-diagnostics nodeBuiltinImport:off -- Tests real filesystem watch events, dir lifecycle, hub sharing, and ServerInternalPaths.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES,
  type LocalMirrorWatchServerMessage,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as WorkspaceWatchService from "./WorkspaceWatchService.ts";
import {
  createManualWatcher,
  makeMirrorServicesLayer,
  sha256Hex,
  withTempDir,
  writeFiles,
} from "./testHarness.ts";

describe("WorkspaceWatchService", () => {
  it.live(
    "emits inline delta (<=64KB), metadata invalidate (>64KB), delete, and overflow rescan_required",
    () =>
      withTempDir("wino-ws-watch-", (root) => {
        const manual = createManualWatcher();

        return Effect.gen(function* () {
          const src = NodePath.join(root, "src");
          yield* Effect.promise(() =>
            writeFiles(root, { "src/small.txt": "init", "src/large.bin": "init" }),
          );
          const svc = yield* WorkspaceWatchService.WorkspaceWatchService;

          const stream = yield* svc.watch({
            watchId: "w1",
            workspaceRoot: root,
            paths: ["src/small.txt", "src/large.bin"],
          });

          const events = yield* Queue.unbounded<LocalMirrorWatchServerMessage>();
          yield* Stream.runForEach(stream, (m) => Queue.offer(events, m)).pipe(Effect.forkScoped);

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(src, "small.txt"), "hello inline"),
          );
          manual.emit(src, { kind: "change", fileName: "small.txt" });
          const e1 = yield* Queue.take(events);
          expect(
            e1.type === "delta" && Buffer.from(e1.contentBase64, "base64").toString("utf8"),
          ).toBe("hello inline");

          const big = new Uint8Array(LOCAL_MIRROR_INLINE_DELTA_MAX_BYTES + 64).fill(0x5a);
          yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(src, "large.bin"), big));
          manual.emit(src, { kind: "change", fileName: "large.bin" });
          const e2 = yield* Queue.take(events);
          expect(e2.type === "invalidate" && e2.kind === "modified" && e2.sha256).toBe(
            sha256Hex(big),
          );

          yield* Effect.promise(() => NodeFSP.unlink(NodePath.join(src, "small.txt")));
          manual.emit(src, { kind: "change", fileName: "small.txt" });
          const e3 = yield* Queue.take(events);
          expect(e3.type === "invalidate" && e3.kind === "deleted").toBe(true);

          manual.emit(src, { kind: "overflow", reason: "watcher_overflow" });
          expect(yield* Queue.take(events)).toEqual({
            type: "rescan_required",
            watchId: "w1",
            reason: "watcher_overflow",
          });
        }).pipe(
          Effect.scoped,
          Effect.provide(makeMirrorServicesLayer([root], { watcher: manual.watcher })),
        );
      }),
  );

  it.live(
    "prunes/re-watches recreated dirs & emits pre-existing files (H5), shares OS handles & pathsOnly (M10), and excludes ServerInternalPaths (C1)",
    () =>
      withTempDir("wino-ws-full-", (root) => {
        const stateBase = NodePath.join(root, ".t3-state");
        const manual = createManualWatcher();

        return Effect.gen(function* () {
          const cfg = yield* ServerConfig.ServerConfig;
          const src = NodePath.join(root, "src");
          yield* Effect.promise(async () => {
            await writeFiles(root, {
              "src/index.ts": "v0",
              "node_modules/.keep": "",
              ".git/.keep": "",
            });
            await writeFiles(cfg.secretsDir, { "s.key": "secret" });
          });

          const svc = yield* WorkspaceWatchService.WorkspaceWatchService;
          const fullStream = yield* svc.watch({ watchId: "w-full", workspaceRoot: root });
          const afterFirst = manual.getWatchCount();

          const lightStream = yield* svc.watch({
            watchId: "w-light",
            workspaceRoot: root,
            pathsOnly: true,
          });

          expect(manual.getWatchCount()).toBe(afterFirst);
          expect([
            manual.listeners.has(src),
            manual.listeners.has(NodePath.join(root, "node_modules")),
            manual.listeners.has(NodePath.join(root, ".git")),
            manual.listeners.has(cfg.secretsDir),
          ]).toEqual([true, false, false, false]);

          const fullEv = yield* Queue.unbounded<LocalMirrorWatchServerMessage>();
          const lightEv = yield* Queue.unbounded<LocalMirrorWatchServerMessage>();

          const f1 = yield* Stream.runForEach(fullStream, (m) => Queue.offer(fullEv, m)).pipe(
            Effect.forkScoped,
          );

          const f2 = yield* Stream.runForEach(lightStream, (m) => Queue.offer(lightEv, m)).pipe(
            Effect.forkScoped,
          );

          manual.emit(src, { kind: "change", fileName: "index.ts.swp" });
          yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(src, "index.ts"), "v1"));
          manual.emit(src, { kind: "change", fileName: "index.ts" });
          const fullMsg = yield* Queue.take(fullEv);
          expect(fullMsg.type === "delta" && fullMsg.relativePath).toBe("src/index.ts");
          expect(yield* Queue.take(lightEv)).toEqual({
            type: "invalidate",
            watchId: "w-light",
            relativePath: "src/index.ts",
            kind: "modified",
            entryKind: "file",
          });

          const subDir = NodePath.join(src, "sub");
          yield* Effect.promise(() => writeFiles(subDir, { "preexisting.ts": "born-with-dir" }));
          manual.emit(src, { kind: "change", fileName: "sub" });
          const seen = new Set<string>();

          for (const m of [yield* Queue.take(fullEv), yield* Queue.take(fullEv)])
            if (m.type === "delta" || m.type === "invalidate") seen.add(m.relativePath);
          expect([
            seen.has("src/sub"),
            seen.has("src/sub/preexisting.ts"),
            manual.listeners.has(subDir),
          ]).toEqual([true, true, true]);

          yield* Effect.promise(() => NodeFSP.rm(subDir, { recursive: true, force: true }));
          manual.emit(src, { kind: "change", fileName: "sub" });
          const delMsg = yield* Queue.take(fullEv);
          expect([
            delMsg.type === "invalidate" && delMsg.kind === "deleted" && delMsg.relativePath,
            manual.listeners.has(subDir),
          ]).toEqual(["src/sub", false]);

          yield* Effect.promise(() => NodeFSP.mkdir(subDir, { recursive: true }));
          manual.emit(src, { kind: "change", fileName: "sub" });
          const recreated = yield* Queue.take(fullEv);
          expect([
            recreated.type === "invalidate" && recreated.relativePath,
            manual.listeners.has(subDir),
          ]).toEqual(["src/sub", true]);

          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(subDir, "after.ts"), "reborn"),
          );
          manual.emit(subDir, { kind: "change", fileName: "after.ts" });
          const afterMsg = yield* Queue.take(fullEv);
          expect(afterMsg.type === "delta" && afterMsg.relativePath).toBe("src/sub/after.ts");

          yield* Fiber.interrupt(f1);
          yield* Fiber.interrupt(f2);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            makeMirrorServicesLayer([root], { watcher: manual.watcher, configBaseDir: stateBase }),
          ),
        );
      }),
  );
});
