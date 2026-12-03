export interface LocalMirrorFileSnapshot {
  readonly kind: "file";
  readonly sha256: string;
  readonly executable: boolean;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface LocalMirrorDirSnapshot {
  readonly kind: "dir";
  readonly mtimeMs?: number;
}

export interface LocalMirrorSymlinkSnapshot {
  readonly kind: "symlink";
  readonly target: string;
  readonly mtimeMs?: number;
}

export type LocalMirrorEntrySnapshot =
  | LocalMirrorFileSnapshot
  | LocalMirrorDirSnapshot
  | LocalMirrorSymlinkSnapshot;

export type LocalMirrorTreeMap = ReadonlyMap<string, LocalMirrorEntrySnapshot>;

export type ThreeWayConflictReason =
  | "divergent-edit"
  | "modify-delete-local"
  | "modify-delete-remote"
  | "type-mismatch"
  | "case-conflict"
  | "nfc-collision";

export type ThreeWayEntryAction =
  | { readonly kind: "noop" }
  | { readonly kind: "advance-ancestor"; readonly entry: LocalMirrorEntrySnapshot | null }
  | {
      readonly kind: "push-file";
      readonly expectedSha256: string;
      readonly local: LocalMirrorFileSnapshot;
    }
  | { readonly kind: "delete-remote-file"; readonly expectedSha256: string }
  | { readonly kind: "pull-file"; readonly remote: LocalMirrorFileSnapshot }
  | { readonly kind: "delete-local-file" }
  | { readonly kind: "push-symlink"; readonly local: LocalMirrorSymlinkSnapshot }
  | { readonly kind: "pull-symlink"; readonly remote: LocalMirrorSymlinkSnapshot }
  | { readonly kind: "delete-remote-symlink" }
  | { readonly kind: "delete-local-symlink" }
  | { readonly kind: "create-remote-dir" }
  | { readonly kind: "create-local-dir" }
  | { readonly kind: "delete-remote-dir" }
  | { readonly kind: "delete-local-dir" }
  | {
      readonly kind: "conflict";
      readonly reason: ThreeWayConflictReason;
      readonly ancestor: LocalMirrorEntrySnapshot | null;
      readonly local: LocalMirrorEntrySnapshot | null;
      readonly remote: LocalMirrorEntrySnapshot | null;
    };

export type WorkspaceReconcileOp =
  | (Exclude<ThreeWayEntryAction, { readonly kind: "noop" }> & { readonly relativePath: string })
  | {
      readonly kind: "rename-local";
      readonly fromRelativePath: string;
      readonly toRelativePath: string;
      readonly remote: LocalMirrorFileSnapshot;
    }
  | {
      readonly kind: "rename-remote";
      readonly fromRelativePath: string;
      readonly toRelativePath: string;
      readonly expectedFromSha256: string;
      readonly local: LocalMirrorFileSnapshot;
    };

export const localMirrorEntriesEqual = (
  a: LocalMirrorEntrySnapshot | null,
  b: LocalMirrorEntrySnapshot | null,
): boolean =>
  !a || !b
    ? a === b
    : a.kind === b.kind &&
      (a.kind === "dir" ||
        (a.kind === "file" &&
          b.kind === "file" &&
          a.sha256 === b.sha256 &&
          a.executable === b.executable) ||
        (a.kind === "symlink" && b.kind === "symlink" && a.target === b.target));

export function reconcileThreeWayEntry({
  ancestor,
  local,
  remote,
}: {
  readonly ancestor: LocalMirrorEntrySnapshot | null;
  readonly local: LocalMirrorEntrySnapshot | null;
  readonly remote: LocalMirrorEntrySnapshot | null;
}): ThreeWayEntryAction {
  const [localSame, remoteSame] = [
    localMirrorEntriesEqual(local, ancestor),
    localMirrorEntriesEqual(remote, ancestor),
  ];

  if (localSame && remoteSame) return { kind: "noop" };

  if (localMirrorEntriesEqual(local, remote)) return { kind: "advance-ancestor", entry: remote };

  if (remoteSame) {
    if (!local) {
      if (ancestor?.kind === "dir") return { kind: "delete-remote-dir" };

      if (ancestor?.kind === "symlink") return { kind: "delete-remote-symlink" };

      return ancestor?.kind === "file"
        ? { kind: "delete-remote-file", expectedSha256: ancestor.sha256 }
        : { kind: "noop" };
    }

    if (ancestor && ancestor.kind !== local.kind)
      return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };

    if (local.kind === "dir") return { kind: "create-remote-dir" };

    if (local.kind === "symlink") return { kind: "push-symlink", local };

    return {
      kind: "push-file",
      expectedSha256: ancestor?.kind === "file" ? ancestor.sha256 : "NONE",
      local,
    };
  }

  if (localSame) {
    if (!remote) {
      if (ancestor?.kind === "dir") return { kind: "delete-local-dir" };

      if (ancestor?.kind === "symlink") return { kind: "delete-local-symlink" };

      return ancestor?.kind === "file" ? { kind: "delete-local-file" } : { kind: "noop" };
    }

    if (ancestor && ancestor.kind !== remote.kind)
      return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };

    if (remote.kind === "dir") return { kind: "create-local-dir" };

    if (remote.kind === "symlink") return { kind: "pull-symlink", remote };

    return { kind: "pull-file", remote };
  }

  return {
    kind: "conflict",
    reason:
      local && remote && local.kind !== remote.kind
        ? "type-mismatch"
        : local && !remote
          ? "modify-delete-local"
          : !local && remote
            ? "modify-delete-remote"
            : "divergent-edit",
    ancestor,
    local,
    remote,
  };
}

const depth = (p: string) => p.split("/").length - 1;
const fileSig = (f: LocalMirrorFileSnapshot) => `${f.sha256}:${f.executable ? 1 : 0}`;

const ORDER: Record<WorkspaceReconcileOp["kind"], number> = {
  "create-local-dir": 0,
  "create-remote-dir": 1,
  "rename-local": 2,
  "rename-remote": 3,
  "pull-file": 4,
  "pull-symlink": 5,
  "push-file": 6,
  "push-symlink": 7,
  "advance-ancestor": 8,
  "delete-local-file": 9,
  "delete-local-symlink": 10,
  "delete-remote-file": 11,
  "delete-remote-symlink": 12,
  "delete-local-dir": 13,
  "delete-remote-dir": 14,
  conflict: 15,
};

function groupBySig<T>(items: readonly T[], getSig: (v: T) => string | null) {
  const m = new Map<string, T[]>();

  for (const v of items) {
    const sig = getSig(v);

    if (sig) (m.get(sig) ?? (m.set(sig, []), m.get(sig)!)).push(v);
  }

  return m;
}

export function reconcileWorkspaceTrees(input: {
  readonly ancestor: LocalMirrorTreeMap;
  readonly local: LocalMirrorTreeMap;
  readonly remote: LocalMirrorTreeMap;
  readonly heldPaths?: ReadonlySet<string>;
}): readonly WorkspaceReconcileOp[] {
  const raw: WorkspaceReconcileOp[] = [];

  for (const relativePath of [
    ...new Set([...input.ancestor.keys(), ...input.local.keys(), ...input.remote.keys()]),
  ].sort()) {
    const ancestor = input.ancestor.get(relativePath) ?? null;

    const act = reconcileThreeWayEntry({
      ancestor,
      local: input.local.get(relativePath) ?? null,
      remote: input.remote.get(relativePath) ?? null,
    });

    if (
      act.kind === "noop" ||
      (input.heldPaths?.has(relativePath) &&
        act.kind !== "advance-ancestor" &&
        act.kind !== "conflict") ||
      ((act.kind === "delete-local-file" || act.kind === "delete-remote-file") &&
        ancestor?.kind !== "file")
    )
      continue;
    raw.push({ ...act, relativePath });
  }

  const drop = new Set<WorkspaceReconcileOp>();
  const renames: WorkspaceReconcileOp[] = [];

  const ancSig = (p: string) => {
    const a = input.ancestor.get(p);

    return a?.kind === "file" ? fileSig(a) : null;
  };

  const pairRenames = <
    D extends WorkspaceReconcileOp & { readonly relativePath: string },
    A extends WorkspaceReconcileOp & { readonly relativePath: string },
  >(
    dels: readonly D[],
    adds: readonly A[],
    addSig: (a: A) => string | null,
    canTarget: (a: A) => boolean,
    mk: (d: D, a: A) => WorkspaceReconcileOp,
  ) => {
    const bySig = groupBySig(adds, addSig);

    for (const [sig, ds] of groupBySig(dels, (d) => ancSig(d.relativePath))) {
      const cs = bySig.get(sig)?.filter(canTarget);

      if (ds.length === 1 && cs?.length === 1) {
        drop.add(ds[0]!);
        drop.add(cs[0]!);
        renames.push(mk(ds[0]!, cs[0]!));
      }
    }
  };

  pairRenames(
    raw.filter(
      (o): o is Extract<WorkspaceReconcileOp, { readonly kind: "delete-local-file" }> =>
        o.kind === "delete-local-file",
    ),
    raw.filter(
      (o): o is Extract<WorkspaceReconcileOp, { readonly kind: "pull-file" }> =>
        o.kind === "pull-file",
    ),
    (o) => fileSig(o.remote),
    (c) => !input.ancestor.has(c.relativePath) && !input.local.has(c.relativePath),
    (d, a) => ({
      kind: "rename-local",
      fromRelativePath: d.relativePath,
      toRelativePath: a.relativePath,
      remote: a.remote,
    }),
  );
  pairRenames(
    raw.filter(
      (o): o is Extract<WorkspaceReconcileOp, { readonly kind: "delete-remote-file" }> =>
        o.kind === "delete-remote-file",
    ),
    raw.filter(
      (o): o is Extract<WorkspaceReconcileOp, { readonly kind: "push-file" }> =>
        o.kind === "push-file",
    ),
    (o) => (o.expectedSha256 === "NONE" ? fileSig(o.local) : null),
    (c) => !input.remote.has(c.relativePath),
    (d, a) => ({
      kind: "rename-remote",
      fromRelativePath: d.relativePath,
      toRelativePath: a.relativePath,
      expectedFromSha256: d.expectedSha256,
      local: a.local,
    }),
  );

  const pathOf = (o: WorkspaceReconcileOp) =>
    "relativePath" in o ? o.relativePath : o.fromRelativePath;

  return [...raw.filter((o) => !drop.has(o)), ...renames].sort((a, b) => {
    const [pa, pb] = [pathOf(a), pathOf(b)];

    return (
      ORDER[a.kind] - ORDER[b.kind] ||
      (a.kind === "create-local-dir" || a.kind === "create-remote-dir"
        ? depth(pa) - depth(pb) || pa.localeCompare(pb)
        : a.kind === "delete-local-dir" || a.kind === "delete-remote-dir"
          ? depth(pb) - depth(pa) || pb.localeCompare(pa)
          : pa.localeCompare(pb))
    );
  });
}
