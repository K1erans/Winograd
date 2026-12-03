import { describe, expect, it } from "vite-plus/test";
import * as Rec from "./localMirrorReconcile.ts";

const f = (sha256: string, executable = false): Rec.LocalMirrorFileSnapshot => ({
  kind: "file",
  sha256,
  executable,
  sizeBytes: 10,
  mtimeMs: 1000,
});

const d: Rec.LocalMirrorDirSnapshot = { kind: "dir", mtimeMs: 1000 };

const l = (target: string): Rec.LocalMirrorSymlinkSnapshot => ({
  kind: "symlink",
  target,
  mtimeMs: 1000,
});

const [A, B, C] = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
const [fA, fB, fC, fAx, lA, lB, lC] = [f(A), f(B), f(C), f(A, true), l("./a"), l("./b"), l("./c")];

describe("localMirrorReconcile", () => {
  it("reconciles entries, detects unilateral renames, orders dirs safely, and isolates conflicts", () => {
    const cases: Array<
      [
        Rec.LocalMirrorEntrySnapshot | null,
        Rec.LocalMirrorEntrySnapshot | null,
        Rec.LocalMirrorEntrySnapshot | null,
        Rec.ThreeWayEntryAction,
      ]
    > = [
      [fA, fA, fA, { kind: "noop" }],
      [fA, fB, fB, { kind: "advance-ancestor", entry: fB }],
      [fA, null, null, { kind: "advance-ancestor", entry: null }],
      [null, fA, null, { kind: "push-file", expectedSha256: "NONE", local: fA }],
      [fA, fAx, fA, { kind: "push-file", expectedSha256: A, local: fAx }],
      [fA, null, fA, { kind: "delete-remote-file", expectedSha256: A }],
      [null, null, fA, { kind: "pull-file", remote: fA }],
      [fA, fA, null, { kind: "delete-local-file" }],
      [null, d, null, { kind: "create-remote-dir" }],
      [null, null, d, { kind: "create-local-dir" }],
      [d, null, d, { kind: "delete-remote-dir" }],
      [d, d, null, { kind: "delete-local-dir" }],
      [null, lA, null, { kind: "push-symlink", local: lA }],
      [lA, lA, lB, { kind: "pull-symlink", remote: lB }],
      [lA, null, lA, { kind: "delete-remote-symlink" }],
      [lA, lA, null, { kind: "delete-local-symlink" }],
      [
        lA,
        lB,
        lC,
        { kind: "conflict", reason: "divergent-edit", ancestor: lA, local: lB, remote: lC },
      ],
      [
        fA,
        fB,
        null,
        { kind: "conflict", reason: "modify-delete-local", ancestor: fA, local: fB, remote: null },
      ],
      [
        fA,
        null,
        fC,
        { kind: "conflict", reason: "modify-delete-remote", ancestor: fA, local: null, remote: fC },
      ],
      [
        null,
        fA,
        d,
        { kind: "conflict", reason: "type-mismatch", ancestor: null, local: fA, remote: d },
      ],
    ];

    for (const [ancestor, local, remote, want] of cases)
      expect(Rec.reconcileThreeWayEntry({ ancestor, local, remote })).toEqual(want);

    const m = (entries: Array<[string, Rec.LocalMirrorEntrySnapshot]>) => new Map(entries);
    expect(
      Rec.reconcileWorkspaceTrees({
        ancestor: m([
          ["old", d],
          ["old/sub", d],
          ["old/a.ts", fA],
          ["rOld.ts", fB],
        ]),
        local: m([
          ["new", d],
          ["new/sub", d],
          ["new/sub/a.ts", fA],
          ["rOld.ts", fB],
        ]),
        remote: m([
          ["old", d],
          ["old/sub", d],
          ["old/a.ts", fA],
          ["rNew.ts", fB],
        ]),
      }).map((o) => o.kind),
    ).toEqual([
      "create-remote-dir",
      "create-remote-dir",
      "rename-local",
      "rename-remote",
      "delete-remote-dir",
      "delete-remote-dir",
    ]);
    expect(
      Rec.reconcileWorkspaceTrees({
        ancestor: m([
          ["c.ts", fA],
          ["ok.ts", fA],
        ]),
        local: m([
          ["c.ts", fB],
          ["ok.ts", fB],
        ]),
        remote: m([
          ["c.ts", fC],
          ["ok.ts", fA],
        ]),
      }).map((o) => o.kind),
    ).toEqual(["push-file", "conflict"]);
  });
});
