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

  if (remoteSame || localSame) {
    const changed = remoteSame ? local : remote;

    if (!changed) {
      if (ancestor?.kind === "dir")
        return { kind: remoteSame ? "delete-remote-dir" : "delete-local-dir" };

      if (ancestor?.kind === "symlink")
        return { kind: remoteSame ? "delete-remote-symlink" : "delete-local-symlink" };

      if (ancestor?.kind !== "file") return { kind: "noop" };

      return remoteSame
        ? { kind: "delete-remote-file", expectedSha256: ancestor.sha256 }
        : { kind: "delete-local-file" };
    }

    if (ancestor && ancestor.kind !== changed.kind)
      return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };

    if (changed.kind === "dir")
      return { kind: remoteSame ? "create-remote-dir" : "create-local-dir" };

    if (changed.kind === "symlink")
      return remoteSame
        ? { kind: "push-symlink", local: changed }
        : { kind: "pull-symlink", remote: changed };

    return remoteSame
      ? {
          kind: "push-file",
          expectedSha256: ancestor?.kind === "file" ? ancestor.sha256 : "NONE",
          local: changed,
        }
      : { kind: "pull-file", remote: changed };
  }

  const reason: ThreeWayConflictReason =
    local && remote && local.kind !== remote.kind
      ? "type-mismatch"
      : local && !remote
        ? "modify-delete-local"
        : !local && remote
          ? "modify-delete-remote"
          : "divergent-edit";

  return { kind: "conflict", reason, ancestor, local, remote };
}

const depth = (p: string) => p.split("/").length - 1;
const fileSig = (f: LocalMirrorFileSnapshot) => `${f.sha256}:${f.executable ? 1 : 0}`;

const ORDER =
  "create-local-dir create-remote-dir rename-local rename-remote pull-file pull-symlink push-file push-symlink advance-ancestor delete-local-file delete-local-symlink delete-remote-file delete-remote-symlink delete-local-dir delete-remote-dir conflict".split(
    " ",
  );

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

  const ofKind = <K extends WorkspaceReconcileOp["kind"]>(k: K) =>
    raw.filter((o): o is Extract<WorkspaceReconcileOp, { readonly kind: K }> => o.kind === k);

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
    const group = <T>(items: readonly T[], f: (v: T) => string | null) => {
      const m = new Map<string, T[]>();

      for (const v of items) {
        const k = f(v);

        if (k) (m.get(k) ?? m.set(k, []).get(k)!).push(v);
      }

      return m;
    };

    const bySig = group(adds, addSig);

    for (const [sig, ds] of group(dels, (d) => {
      const a = input.ancestor.get(d.relativePath);

      return a?.kind === "file" ? fileSig(a) : null;
    })) {
      const cs = bySig.get(sig)?.filter(canTarget);

      if (ds.length === 1 && cs?.length === 1) {
        drop.add(ds[0]!);
        drop.add(cs[0]!);
        renames.push(mk(ds[0]!, cs[0]!));
      }
    }
  };

  pairRenames(
    ofKind("delete-local-file"),
    ofKind("pull-file"),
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
    ofKind("delete-remote-file"),
    ofKind("push-file"),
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
      ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) ||
      (a.kind === "create-local-dir" || a.kind === "create-remote-dir"
        ? depth(pa) - depth(pb) || pa.localeCompare(pb)
        : a.kind === "delete-local-dir" || a.kind === "delete-remote-dir"
          ? depth(pb) - depth(pa) || pb.localeCompare(pa)
          : pa.localeCompare(pb))
    );
  });
}
