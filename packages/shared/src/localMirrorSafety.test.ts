import { describe, expect, it } from "vite-plus/test";

import {
  reconcileWorkspaceTrees,
  type LocalMirrorEntrySnapshot,
  type LocalMirrorFileSnapshot,
} from "./localMirrorReconcile.ts";
import {
  evaluateMassDeletionCircuitBreaker,
  filterHeldConflictOps,
  formatUnifiedConflictDiff,
  isBinaryContent,
  normalizeConflictResolution,
} from "./localMirrorSafety.ts";

function makeFile(sha256: string, executable = false): LocalMirrorFileSnapshot {
  return {
    kind: "file",
    sha256,
    executable,
    sizeBytes: 10,
    mtimeMs: 1000,
  };
}

function makeFileTree(count: number, prefix = "file"): Map<string, LocalMirrorEntrySnapshot> {
  const tree = new Map<string, LocalMirrorEntrySnapshot>();

  for (let i = 0; i < count; i++) {
    tree.set(`${prefix}-${String(i).padStart(3, "0")}.ts`, makeFile(`sha-${i}`));
  }

  return tree;
}

describe("evaluateMassDeletionCircuitBreaker", () => {
  it("halts when Local root is emptied from O >= 2 files to 0", () => {
    const ancestor = makeFileTree(2);
    const local = new Map<string, LocalMirrorEntrySnapshot>();
    const remote = makeFileTree(2);
    const ops = reconcileWorkspaceTrees({ ancestor, local, remote });

    const trigger = evaluateMassDeletionCircuitBreaker({ ancestor, local, remote, ops });

    expect(trigger).toEqual({
      kind: "root-emptied",
      direction: "local-to-remote",
      ancestorFileCount: 2,
      deletedFileCount: 2,
      remainingFileCount: 0,
      ratio: 1,
      deletedPaths: ["file-000.ts", "file-001.ts"],
    });
  });

  it("halts when Remote root is emptied from O >= 2 files to 0", () => {
    const ancestor = makeFileTree(3);
    const local = makeFileTree(3);
    const remote = new Map<string, LocalMirrorEntrySnapshot>();
    const ops = reconcileWorkspaceTrees({ ancestor, local, remote });

    const trigger = evaluateMassDeletionCircuitBreaker({ ancestor, local, remote, ops });

    expect(trigger).toEqual({
      kind: "root-emptied",
      direction: "remote-to-local",
      ancestorFileCount: 3,
      deletedFileCount: 3,
      remainingFileCount: 0,
      ratio: 1,
      deletedPaths: ["file-000.ts", "file-001.ts", "file-002.ts"],
    });
  });

  it("does not trigger root-emptied when Ancestor O had only 1 file", () => {
    const ancestor = makeFileTree(1);
    const local = new Map<string, LocalMirrorEntrySnapshot>();
    const remote = makeFileTree(1);
    const ops = reconcileWorkspaceTrees({ ancestor, local, remote });

    expect(evaluateMassDeletionCircuitBreaker({ ancestor, local, remote, ops })).toBeNull();
  });

  it("pauses Local -> Remote mass deletes exceeding both 50% and 50 files", () => {
    const ancestor = makeFileTree(100);
    const local = makeFileTree(100);
    const remote = makeFileTree(100);

    for (let i = 0; i < 51; i++) {
      local.delete(`file-${String(i).padStart(3, "0")}.ts`);
    }

    const ops = reconcileWorkspaceTrees({ ancestor, local, remote });
    const trigger = evaluateMassDeletionCircuitBreaker({ ancestor, local, remote, ops });

    expect(trigger).not.toBeNull();
    expect(trigger?.kind).toBe("local-mass-delete");
    expect(trigger?.direction).toBe("local-to-remote");
    expect(trigger?.ancestorFileCount).toBe(100);
    expect(trigger?.deletedFileCount).toBe(51);
    expect(trigger?.remainingFileCount).toBe(49);
    expect(trigger?.ratio).toBeCloseTo(0.51);
    expect(trigger?.deletedPaths).toHaveLength(51);
  });

  it("allows Local -> Remote deletes at exact boundary of 50 files or 50%", () => {
    // 50 of 60 deleted (>50%, but NOT >50 files)
    const ancSmall = makeFileTree(60);
    const locSmall = makeFileTree(60);

    for (let i = 0; i < 50; i++) {
      locSmall.delete(`file-${String(i).padStart(3, "0")}.ts`);
    }

    const opsSmall = reconcileWorkspaceTrees({
      ancestor: ancSmall,
      local: locSmall,
      remote: ancSmall,
    });

    expect(
      evaluateMassDeletionCircuitBreaker({
        ancestor: ancSmall,
        local: locSmall,
        remote: ancSmall,
        ops: opsSmall,
      }),
    ).toBeNull();

    // 60 of 120 deleted (>50 files, but exact 50%, NOT >50%)
    const ancExactHalf = makeFileTree(120);
    const locExactHalf = makeFileTree(120);

    for (let i = 0; i < 60; i++) {
      locExactHalf.delete(`file-${String(i).padStart(3, "0")}.ts`);
    }

    const opsHalf = reconcileWorkspaceTrees({
      ancestor: ancExactHalf,
      local: locExactHalf,
      remote: ancExactHalf,
    });

    expect(
      evaluateMassDeletionCircuitBreaker({
        ancestor: ancExactHalf,
        local: locExactHalf,
        remote: ancExactHalf,
        ops: opsHalf,
      }),
    ).toBeNull();
  });

  it("allows Remote -> Local branch switches deleting >50% and >50 files when root is not emptied", () => {
    const ancestor = makeFileTree(100);
    const local = makeFileTree(100);
    const remote = makeFileTree(100);

    for (let i = 0; i < 80; i++) {
      remote.delete(`file-${String(i).padStart(3, "0")}.ts`);
    }

    const ops = reconcileWorkspaceTrees({ ancestor, local, remote });

    expect(evaluateMassDeletionCircuitBreaker({ ancestor, local, remote, ops })).toBeNull();
  });

  it("does not count Local -> Remote renames as mass deletions", () => {
    const ancestor = makeFileTree(100);
    const local = new Map<string, LocalMirrorEntrySnapshot>();
    const remote = makeFileTree(100);

    for (let i = 0; i < 100; i++) {
      local.set(`renamed-${String(i).padStart(3, "0")}.ts`, makeFile(`sha-${i}`));
    }

    const ops = reconcileWorkspaceTrees({ ancestor, local, remote });

    expect(evaluateMassDeletionCircuitBreaker({ ancestor, local, remote, ops })).toBeNull();
  });
});

describe("path-scoped Conflict Hold filtering", () => {
  it("pauses only held paths while letting unaffected paths sync normally and auto-converging identical edits", () => {
    const ancestor = new Map<string, LocalMirrorEntrySnapshot>([
      ["held.ts", makeFile("sha-anc")],
      ["clean.ts", makeFile("sha-clean-anc")],
      ["converged.ts", makeFile("sha-conv-anc")],
    ]);

    const local = new Map<string, LocalMirrorEntrySnapshot>([
      ["held.ts", makeFile("sha-local")],
      ["clean.ts", makeFile("sha-clean-local")],
      ["converged.ts", makeFile("sha-same")],
    ]);

    const remote = new Map<string, LocalMirrorEntrySnapshot>([
      ["held.ts", makeFile("sha-anc")],
      ["clean.ts", makeFile("sha-clean-anc")],
      ["converged.ts", makeFile("sha-same")],
    ]);

    const heldPaths = new Set(["held.ts", "converged.ts"]);
    const ops = reconcileWorkspaceTrees({ ancestor, local, remote, heldPaths });

    expect(ops).toEqual([
      {
        kind: "push-file",
        relativePath: "clean.ts",
        expectedSha256: "sha-clean-anc",
        local: makeFile("sha-clean-local"),
      },
      {
        kind: "advance-ancestor",
        relativePath: "converged.ts",
        entry: makeFile("sha-same"),
      },
    ]);
  });

  it("suppresses renames involving a held source or destination path", () => {
    const ops = reconcileWorkspaceTrees({
      ancestor: new Map<string, LocalMirrorEntrySnapshot>([
        ["old.ts", makeFile("sha-1")],
        ["other.ts", makeFile("sha-2")],
      ]),
      local: new Map<string, LocalMirrorEntrySnapshot>([
        ["new.ts", makeFile("sha-1")],
        ["other.ts", makeFile("sha-2-edited")],
      ]),
      remote: new Map<string, LocalMirrorEntrySnapshot>([
        ["old.ts", makeFile("sha-1")],
        ["other.ts", makeFile("sha-2")],
      ]),
    });

    const filtered = filterHeldConflictOps(ops, new Set(["old.ts"]));

    expect(filtered).toEqual([
      {
        kind: "push-file",
        relativePath: "other.ts",
        expectedSha256: "sha-2",
        local: makeFile("sha-2-edited"),
      },
    ]);
  });
});

describe("normalizeConflictResolution", () => {
  it("maps Modify-vs-Delete actions to the right side for both race directions", () => {
    // Local modified, remote deleted
    expect(normalizeConflictResolution("modify-delete-local", "keep-modified")).toBe("keep-local");
    expect(normalizeConflictResolution("modify-delete-local", "confirm-delete")).toBe(
      "keep-remote",
    );

    // Local deleted, remote modified
    expect(normalizeConflictResolution("modify-delete-remote", "keep-modified")).toBe(
      "keep-remote",
    );
    expect(normalizeConflictResolution("modify-delete-remote", "confirm-delete")).toBe(
      "keep-local",
    );

    // Divergent edits
    expect(normalizeConflictResolution("divergent-edit", "keep-local")).toBe("keep-local");
    expect(normalizeConflictResolution("divergent-edit", "keep-remote")).toBe("keep-remote");
  });
});

describe("formatUnifiedConflictDiff and isBinaryContent", () => {
  it("renders a unified diff between remote and local text content", () => {
    const diff = formatUnifiedConflictDiff({
      relativePath: "src/app.ts",
      remoteText: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
      localText: "const a = 1;\nconst b = 20;\nconst c = 3;\n",
    });

    expect(diff).toContain("--- remote/src/app.ts");
    expect(diff).toContain("+++ local/src/app.ts");
    expect(diff).toContain("-const b = 2;");
    expect(diff).toContain("+const b = 20;");
  });

  it("renders deletion diff cleanly when one side is null", () => {
    const diff = formatUnifiedConflictDiff({
      relativePath: "gone.txt",
      remoteText: null,
      localText: "kept locally\n",
    });

    expect(diff).toContain("--- /dev/null");
    expect(diff).toContain("+++ local/gone.txt");
    expect(diff).toContain("+kept locally");
  });

  it("detects binary content via NUL bytes", () => {
    expect(isBinaryContent(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]))).toBe(true);
    expect(isBinaryContent(new TextEncoder().encode("plain utf-8 text\n"))).toBe(false);
  });
});
