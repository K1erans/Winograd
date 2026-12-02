import { describe, expect, it } from "vite-plus/test";

import {
  reconcileThreeWayEntry,
  reconcileWorkspaceTrees,
  type LocalMirrorDirSnapshot,
  type LocalMirrorEntrySnapshot,
  type LocalMirrorFileSnapshot,
  type LocalMirrorSymlinkSnapshot,
} from "./localMirrorReconcile.ts";

const file = (
  sha256: string,
  executable = false,
  sizeBytes = 10,
  mtimeMs = 1000,
): LocalMirrorFileSnapshot => ({
  kind: "file",
  sha256,
  executable,
  sizeBytes,
  mtimeMs,
});

const dir = (mtimeMs = 1000): LocalMirrorDirSnapshot => ({
  kind: "dir",
  mtimeMs,
});

const symlink = (target: string, mtimeMs = 1000): LocalMirrorSymlinkSnapshot => ({
  kind: "symlink",
  target,
  mtimeMs,
});

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

describe("reconcileThreeWayEntry", () => {
  it("absorbs echoes as noop when local and remote both match ancestor", () => {
    const ancestor = file(SHA_A, false, 10, 1000);
    const local = file(SHA_A, false, 10, 2000);
    const remote = file(SHA_A, false, 10, 3000);

    expect(reconcileThreeWayEntry({ ancestor, local, remote })).toEqual({ kind: "noop" });
    expect(reconcileThreeWayEntry({ ancestor: null, local: null, remote: null })).toEqual({
      kind: "noop",
    });
  });

  it("auto-converges identical concurrent edits, creates, and deletes by advancing ancestor", () => {
    const ancestor = file(SHA_A);
    const editedLocal = file(SHA_B, true, 24, 1500);
    const editedRemote = file(SHA_B, true, 24, 1600);

    expect(reconcileThreeWayEntry({ ancestor, local: editedLocal, remote: editedRemote })).toEqual({
      kind: "advance-ancestor",
      entry: editedRemote,
    });

    // Both created identical file with no prior ancestor
    expect(
      reconcileThreeWayEntry({ ancestor: null, local: editedLocal, remote: editedRemote }),
    ).toEqual({
      kind: "advance-ancestor",
      entry: editedRemote,
    });

    // Both deleted the same file
    expect(reconcileThreeWayEntry({ ancestor, local: null, remote: null })).toEqual({
      kind: "advance-ancestor",
      entry: null,
    });
  });

  it("propagates unilateral local and remote creates, edits, exec-bit changes, and deletes", () => {
    const base = file(SHA_A);
    const updated = file(SHA_B);
    const execFlipped = file(SHA_A, true);

    expect(reconcileThreeWayEntry({ ancestor: null, local: base, remote: null })).toEqual({
      kind: "push-file",
      expectedSha256: "NONE",
      local: base,
    });

    expect(reconcileThreeWayEntry({ ancestor: base, local: updated, remote: base })).toEqual({
      kind: "push-file",
      expectedSha256: SHA_A,
      local: updated,
    });

    expect(reconcileThreeWayEntry({ ancestor: base, local: execFlipped, remote: base })).toEqual({
      kind: "push-file",
      expectedSha256: SHA_A,
      local: execFlipped,
    });

    expect(reconcileThreeWayEntry({ ancestor: base, local: null, remote: base })).toEqual({
      kind: "delete-remote-file",
      expectedSha256: SHA_A,
    });

    expect(reconcileThreeWayEntry({ ancestor: null, local: null, remote: base })).toEqual({
      kind: "pull-file",
      remote: base,
    });

    expect(reconcileThreeWayEntry({ ancestor: base, local: base, remote: updated })).toEqual({
      kind: "pull-file",
      remote: updated,
    });

    expect(reconcileThreeWayEntry({ ancestor: base, local: base, remote: null })).toEqual({
      kind: "delete-local-file",
    });
  });

  it("handles directory creates, deletes, and identical dir states", () => {
    expect(reconcileThreeWayEntry({ ancestor: null, local: dir(), remote: null })).toEqual({
      kind: "create-remote-dir",
    });
    expect(reconcileThreeWayEntry({ ancestor: null, local: null, remote: dir() })).toEqual({
      kind: "create-local-dir",
    });
    expect(reconcileThreeWayEntry({ ancestor: dir(), local: null, remote: dir() })).toEqual({
      kind: "delete-remote-dir",
    });
    expect(reconcileThreeWayEntry({ ancestor: dir(), local: dir(), remote: null })).toEqual({
      kind: "delete-local-dir",
    });
    expect(reconcileThreeWayEntry({ ancestor: null, local: dir(), remote: dir() })).toEqual({
      kind: "advance-ancestor",
      entry: dir(),
    });
  });

  it("handles portable symlink creates, target updates, deletes, convergence, and type mismatches", () => {
    const linkA = symlink("./a.ts");
    const linkB = symlink("./b.ts");

    expect(reconcileThreeWayEntry({ ancestor: null, local: linkA, remote: null })).toEqual({
      kind: "push-symlink",
      local: linkA,
    });
    expect(reconcileThreeWayEntry({ ancestor: null, local: null, remote: linkA })).toEqual({
      kind: "pull-symlink",
      remote: linkA,
    });
    expect(reconcileThreeWayEntry({ ancestor: linkA, local: linkB, remote: linkA })).toEqual({
      kind: "push-symlink",
      local: linkB,
    });
    expect(reconcileThreeWayEntry({ ancestor: linkA, local: linkA, remote: linkB })).toEqual({
      kind: "pull-symlink",
      remote: linkB,
    });
    expect(reconcileThreeWayEntry({ ancestor: linkA, local: null, remote: linkA })).toEqual({
      kind: "delete-remote-symlink",
    });
    expect(reconcileThreeWayEntry({ ancestor: linkA, local: linkA, remote: null })).toEqual({
      kind: "delete-local-symlink",
    });
    expect(reconcileThreeWayEntry({ ancestor: linkA, local: linkB, remote: linkB })).toEqual({
      kind: "advance-ancestor",
      entry: linkB,
    });
    expect(
      reconcileThreeWayEntry({ ancestor: linkA, local: linkB, remote: symlink("./c.ts") }),
    ).toEqual({
      kind: "conflict",
      reason: "divergent-edit",
      ancestor: linkA,
      local: linkB,
      remote: symlink("./c.ts"),
    });
    expect(reconcileThreeWayEntry({ ancestor: null, local: file(SHA_A), remote: linkA })).toEqual({
      kind: "conflict",
      reason: "type-mismatch",
      ancestor: null,
      local: file(SHA_A),
      remote: linkA,
    });
  });

  it("raises conflicts on divergent edits, modify-vs-delete, and file/dir type mismatch", () => {
    const base = file(SHA_A);
    const localEdit = file(SHA_B);
    const remoteEdit = file(SHA_C);

    expect(
      reconcileThreeWayEntry({ ancestor: base, local: localEdit, remote: remoteEdit }),
    ).toEqual({
      kind: "conflict",
      reason: "divergent-edit",
      ancestor: base,
      local: localEdit,
      remote: remoteEdit,
    });

    expect(reconcileThreeWayEntry({ ancestor: base, local: localEdit, remote: null })).toEqual({
      kind: "conflict",
      reason: "modify-delete-local",
      ancestor: base,
      local: localEdit,
      remote: null,
    });

    expect(reconcileThreeWayEntry({ ancestor: base, local: null, remote: remoteEdit })).toEqual({
      kind: "conflict",
      reason: "modify-delete-remote",
      ancestor: base,
      local: null,
      remote: remoteEdit,
    });

    expect(reconcileThreeWayEntry({ ancestor: null, local: base, remote: dir() })).toEqual({
      kind: "conflict",
      reason: "type-mismatch",
      ancestor: null,
      local: base,
      remote: dir(),
    });
  });
});

describe("reconcileWorkspaceTrees", () => {
  it("detects unilateral local and remote renames and orders dir creates/deletes safely", () => {
    const ancestor = new Map<string, LocalMirrorEntrySnapshot>([
      ["oldDir", dir()],
      ["oldDir/sub", dir()],
      ["oldDir/a.ts", file(SHA_A)],
      ["remoteOld.ts", file(SHA_B)],
      ["same.ts", file(SHA_C)],
    ]);

    const local = new Map<string, LocalMirrorEntrySnapshot>([
      ["newDir", dir()],
      ["newDir/nested", dir()],
      ["newDir/nested/a.ts", file(SHA_A)],
      ["remoteOld.ts", file(SHA_B)],
      ["same.ts", file(SHA_C)],
    ]);

    const remote = new Map<string, LocalMirrorEntrySnapshot>([
      ["oldDir", dir()],
      ["oldDir/sub", dir()],
      ["oldDir/a.ts", file(SHA_A)],
      ["remoteNew.ts", file(SHA_B)],
      ["same.ts", file(SHA_C)],
    ]);

    const ops = reconcileWorkspaceTrees({ ancestor, local, remote });

    expect(ops).toEqual([
      { kind: "create-remote-dir", relativePath: "newDir" },
      { kind: "create-remote-dir", relativePath: "newDir/nested" },
      {
        kind: "rename-local",
        fromRelativePath: "remoteOld.ts",
        toRelativePath: "remoteNew.ts",
        remote: file(SHA_B),
      },
      {
        kind: "rename-remote",
        fromRelativePath: "oldDir/a.ts",
        toRelativePath: "newDir/nested/a.ts",
        expectedFromSha256: SHA_A,
        local: file(SHA_A),
      },
      { kind: "delete-remote-dir", relativePath: "oldDir/sub" },
      { kind: "delete-remote-dir", relativePath: "oldDir" },
    ]);
  });

  it("isolates path-scoped conflicts while still syncing clean sibling paths", () => {
    const ancestor = new Map<string, LocalMirrorEntrySnapshot>([
      ["conflict.ts", file(SHA_A)],
      ["clean.ts", file(SHA_A)],
    ]);

    const local = new Map<string, LocalMirrorEntrySnapshot>([
      ["conflict.ts", file(SHA_B)],
      ["clean.ts", file(SHA_B)],
    ]);

    const remote = new Map<string, LocalMirrorEntrySnapshot>([
      ["conflict.ts", file(SHA_C)],
      ["clean.ts", file(SHA_A)],
    ]);

    const ops = reconcileWorkspaceTrees({ ancestor, local, remote });

    expect(ops).toEqual([
      { kind: "push-file", relativePath: "clean.ts", expectedSha256: SHA_A, local: file(SHA_B) },
      {
        kind: "conflict",
        relativePath: "conflict.ts",
        reason: "divergent-edit",
        ancestor: file(SHA_A),
        local: file(SHA_B),
        remote: file(SHA_C),
      },
    ]);
  });
});
