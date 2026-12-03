import { describe, expect, it } from "vite-plus/test";
import { reconcileWorkspaceTrees, type LocalMirrorEntrySnapshot } from "./localMirrorReconcile.ts";
import * as Safety from "./localMirrorSafety.ts";

const f = (sha256: string): LocalMirrorEntrySnapshot => ({
  kind: "file",
  sha256,
  executable: false,
  sizeBytes: 10,
  mtimeMs: 1000,
});

const tree = (n: number, p = "f") =>
  new Map<string, LocalMirrorEntrySnapshot>(
    Array.from({ length: n }, (_, i) => [`${p}${i}.ts`, f(`s${i}`)]),
  );

const dropN = (n: number, del: number) => {
  const t = tree(n);

  for (let i = 0; i < del; i += 1) t.delete(`f${i}.ts`);

  return t;
};

const evalB = (
  ancestor: Map<string, LocalMirrorEntrySnapshot>,
  local: Map<string, LocalMirrorEntrySnapshot>,
  remote: Map<string, LocalMirrorEntrySnapshot>,
) =>
  Safety.evaluateMassDeletionCircuitBreaker({
    ancestor,
    local,
    remote,
    ops: reconcileWorkspaceTrees({ ancestor, local, remote }),
  });

describe("localMirrorSafety", () => {
  it("enforces circuit breakers, normalizes conflict actions, diffs, and detects binary", () => {
    expect([
      evalB(tree(2), new Map(), tree(2)),
      evalB(tree(3), tree(3), new Map()),
      evalB(tree(100), dropN(100, 51), tree(100)),
    ]).toMatchObject([
      { kind: "root-emptied", direction: "local-to-remote", deletedFileCount: 2 },
      { kind: "root-emptied", direction: "remote-to-local", deletedFileCount: 3 },
      { kind: "local-mass-delete", deletedFileCount: 51 },
    ]);
    expect([
      evalB(tree(1), new Map(), tree(1)),
      evalB(tree(60), dropN(60, 50), tree(60)),
      evalB(tree(120), dropN(120, 60), tree(120)),
      evalB(tree(100), tree(100), dropN(100, 80)),
      evalB(tree(100), tree(100, "r"), tree(100)),
    ]).toEqual([null, null, null, null, null]);
    expect([
      Safety.normalizeConflictResolution("modify-delete-local", "keep-modified"),
      Safety.normalizeConflictResolution("modify-delete-local", "confirm-delete"),
      Safety.normalizeConflictResolution("modify-delete-remote", "keep-modified"),
      Safety.normalizeConflictResolution("modify-delete-remote", "confirm-delete"),
    ]).toEqual(["keep-local", "keep-remote", "keep-remote", "keep-local"]);

    const diff = Safety.formatUnifiedConflictDiff({
      relativePath: "a.ts",
      remoteText: "a\nb\nc\n",
      localText: "a\nB\nc\n",
    });

    expect(diff.includes("--- remote/a.ts") && diff.includes("-b") && diff.includes("+B")).toBe(
      true,
    );
    expect(
      Safety.formatUnifiedConflictDiff({
        relativePath: "g.txt",
        remoteText: null,
        localText: "k\n",
      }),
    ).toContain("--- /dev/null");
    expect([
      Safety.isBinaryContent(new Uint8Array([0x89, 0x00])),
      Safety.isBinaryContent(new TextEncoder().encode("ok\n")),
    ]).toEqual([true, false]);
  });
});
