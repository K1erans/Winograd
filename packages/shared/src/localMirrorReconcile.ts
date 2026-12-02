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
  | { readonly kind: "create-local-dir"; readonly relativePath: string }
  | { readonly kind: "create-remote-dir"; readonly relativePath: string }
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
    }
  | {
      readonly kind: "pull-file";
      readonly relativePath: string;
      readonly remote: LocalMirrorFileSnapshot;
    }
  | {
      readonly kind: "push-file";
      readonly relativePath: string;
      readonly expectedSha256: string;
      readonly local: LocalMirrorFileSnapshot;
    }
  | {
      readonly kind: "pull-symlink";
      readonly relativePath: string;
      readonly remote: LocalMirrorSymlinkSnapshot;
    }
  | {
      readonly kind: "push-symlink";
      readonly relativePath: string;
      readonly local: LocalMirrorSymlinkSnapshot;
    }
  | { readonly kind: "delete-local-symlink"; readonly relativePath: string }
  | { readonly kind: "delete-remote-symlink"; readonly relativePath: string }
  | { readonly kind: "delete-local-file"; readonly relativePath: string }
  | {
      readonly kind: "delete-remote-file";
      readonly relativePath: string;
      readonly expectedSha256: string;
    }
  | { readonly kind: "delete-local-dir"; readonly relativePath: string }
  | { readonly kind: "delete-remote-dir"; readonly relativePath: string }
  | {
      readonly kind: "advance-ancestor";
      readonly relativePath: string;
      readonly entry: LocalMirrorEntrySnapshot | null;
    }
  | {
      readonly kind: "conflict";
      readonly relativePath: string;
      readonly reason: ThreeWayConflictReason;
      readonly ancestor: LocalMirrorEntrySnapshot | null;
      readonly local: LocalMirrorEntrySnapshot | null;
      readonly remote: LocalMirrorEntrySnapshot | null;
    };

function entriesEqual(
  a: LocalMirrorEntrySnapshot | null,
  b: LocalMirrorEntrySnapshot | null,
): boolean {
  if (a === null || b === null) return a === b;

  if (a.kind !== b.kind) return false;

  if (a.kind === "dir" && b.kind === "dir") return true;

  if (a.kind === "file" && b.kind === "file") {
    return a.sha256 === b.sha256 && a.executable === b.executable;
  }

  if (a.kind === "symlink" && b.kind === "symlink") {
    return a.target === b.target;
  }

  return false;
}

/**
 * Pure 3-way Ancestor O reconciliation for a single normalized workspace-relative path.
 * Implements state-based echo absorption (L === O -> noop), identical-edit auto-convergence
 * (D_L === D_R !== O -> advance-ancestor), unilateral propagation, and path-scoped conflict detection.
 */
export function reconcileThreeWayEntry(input: {
  readonly ancestor: LocalMirrorEntrySnapshot | null;
  readonly local: LocalMirrorEntrySnapshot | null;
  readonly remote: LocalMirrorEntrySnapshot | null;
}): ThreeWayEntryAction {
  const { ancestor, local, remote } = input;
  const localMatchesAncestor = entriesEqual(local, ancestor);
  const remoteMatchesAncestor = entriesEqual(remote, ancestor);

  if (localMatchesAncestor && remoteMatchesAncestor) {
    return { kind: "noop" };
  }

  // Identical concurrent transition (both edited to same sha256+exec, both created same, or both deleted).
  if (entriesEqual(local, remote)) {
    return { kind: "advance-ancestor", entry: remote };
  }

  // Unilateral Local change (Remote unchanged from Ancestor O).
  if (remoteMatchesAncestor) {
    if (local === null) {
      if (ancestor?.kind === "dir") return { kind: "delete-remote-dir" };

      if (ancestor?.kind === "symlink") return { kind: "delete-remote-symlink" };

      if (ancestor?.kind === "file") {
        return { kind: "delete-remote-file", expectedSha256: ancestor.sha256 };
      }

      return { kind: "noop" };
    }

    if (local.kind === "dir") {
      if (ancestor !== null && ancestor.kind !== "dir") {
        return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };
      }

      return { kind: "create-remote-dir" };
    }

    if (local.kind === "symlink") {
      if (ancestor !== null && ancestor.kind !== "symlink") {
        return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };
      }

      return { kind: "push-symlink", local };
    }

    if (ancestor !== null && ancestor.kind !== "file") {
      return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };
    }

    return {
      kind: "push-file",
      expectedSha256: ancestor?.kind === "file" ? ancestor.sha256 : "NONE",
      local,
    };
  }

  // Unilateral Remote change (Local unchanged from Ancestor O).
  if (localMatchesAncestor) {
    if (remote === null) {
      if (ancestor?.kind === "dir") return { kind: "delete-local-dir" };

      if (ancestor?.kind === "symlink") return { kind: "delete-local-symlink" };

      if (ancestor?.kind === "file") return { kind: "delete-local-file" };

      return { kind: "noop" };
    }

    if (remote.kind === "dir") {
      if (ancestor !== null && ancestor.kind !== "dir") {
        return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };
      }

      return { kind: "create-local-dir" };
    }

    if (remote.kind === "symlink") {
      if (ancestor !== null && ancestor.kind !== "symlink") {
        return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };
      }

      return { kind: "pull-symlink", remote };
    }

    if (ancestor !== null && ancestor.kind !== "file") {
      return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };
    }

    return { kind: "pull-file", remote };
  }

  // Both sides changed differently from Ancestor O.
  if (local !== null && remote !== null && local.kind !== remote.kind) {
    return { kind: "conflict", reason: "type-mismatch", ancestor, local, remote };
  }

  if (local !== null && remote === null) {
    return { kind: "conflict", reason: "modify-delete-local", ancestor, local, remote };
  }

  if (local === null && remote !== null) {
    return { kind: "conflict", reason: "modify-delete-remote", ancestor, local, remote };
  }

  return { kind: "conflict", reason: "divergent-edit", ancestor, local, remote };
}

function pathDepth(relativePath: string): number {
  let depth = 0;

  for (let i = 0; i < relativePath.length; i++) {
    if (relativePath.charCodeAt(i) === 47) depth += 1;
  }

  return depth;
}

function fileSignature(file: LocalMirrorFileSnapshot): string {
  return `${file.sha256}:${file.executable ? 1 : 0}`;
}

function sortAscPath(a: string, b: string): number {
  const depthDiff = pathDepth(a) - pathDepth(b);

  return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
}

function sortDescPath(a: string, b: string): number {
  const depthDiff = pathDepth(b) - pathDepth(a);

  return depthDiff !== 0 ? depthDiff : b.localeCompare(a);
}

/**
 * Reconciles full workspace trees (Ancestor O, Local L, Remote R), collapses unique unilateral
 * delete+create pairs into intra-workspace renames, and emits operations in dependency-safe order
 * (parent dirs created first, renames, file transfers, file deletes, child dirs deleted deepest-first).
 */
export function reconcileWorkspaceTrees(input: {
  readonly ancestor: LocalMirrorTreeMap;
  readonly local: LocalMirrorTreeMap;
  readonly remote: LocalMirrorTreeMap;
  readonly heldPaths?: ReadonlySet<string>;
}): readonly WorkspaceReconcileOp[] {
  const heldPaths = input.heldPaths;
  const allPaths = new Set<string>();

  for (const key of input.ancestor.keys()) allPaths.add(key);

  for (const key of input.local.keys()) allPaths.add(key);

  for (const key of input.remote.keys()) allPaths.add(key);

  const createLocalDirs: string[] = [];
  const createRemoteDirs: string[] = [];
  const pullFiles = new Map<string, LocalMirrorFileSnapshot>();
  const pullSymlinks = new Map<string, LocalMirrorSymlinkSnapshot>();
  const pushSymlinks = new Map<string, LocalMirrorSymlinkSnapshot>();
  const deleteLocalSymlinks: string[] = [];
  const deleteRemoteSymlinks: string[] = [];

  const pushFiles = new Map<
    string,
    { readonly expectedSha256: string; readonly local: LocalMirrorFileSnapshot }
  >();

  const deleteLocalFiles = new Map<string, LocalMirrorFileSnapshot>();

  const deleteRemoteFiles = new Map<
    string,
    { readonly expectedSha256: string; readonly ancestor: LocalMirrorFileSnapshot }
  >();

  const deleteLocalDirs: string[] = [];
  const deleteRemoteDirs: string[] = [];

  const advanceAncestors: Array<{
    readonly relativePath: string;
    readonly entry: LocalMirrorEntrySnapshot | null;
  }> = [];

  const conflicts: Array<Extract<WorkspaceReconcileOp, { readonly kind: "conflict" }>> = [];

  for (const relativePath of [...allPaths].sort()) {
    const ancestor = input.ancestor.get(relativePath) ?? null;
    const local = input.local.get(relativePath) ?? null;
    const remote = input.remote.get(relativePath) ?? null;
    const action = reconcileThreeWayEntry({ ancestor, local, remote });

    if (
      heldPaths !== undefined &&
      heldPaths.has(relativePath) &&
      action.kind !== "advance-ancestor" &&
      action.kind !== "conflict"
    ) {
      continue;
    }

    switch (action.kind) {
      case "noop":
        break;
      case "advance-ancestor":
        advanceAncestors.push({ relativePath, entry: action.entry });
        break;
      case "create-local-dir":
        createLocalDirs.push(relativePath);
        break;
      case "create-remote-dir":
        createRemoteDirs.push(relativePath);
        break;
      case "pull-file":
        pullFiles.set(relativePath, action.remote);
        break;
      case "pull-symlink":
        pullSymlinks.set(relativePath, action.remote);
        break;
      case "push-file":
        pushFiles.set(relativePath, {
          expectedSha256: action.expectedSha256,
          local: action.local,
        });
        break;
      case "push-symlink":
        pushSymlinks.set(relativePath, action.local);
        break;
      case "delete-local-symlink":
        deleteLocalSymlinks.push(relativePath);
        break;
      case "delete-remote-symlink":
        deleteRemoteSymlinks.push(relativePath);
        break;
      case "delete-local-file":
        if (ancestor?.kind === "file") {
          deleteLocalFiles.set(relativePath, ancestor);
        }

        break;
      case "delete-remote-file":
        if (ancestor?.kind === "file") {
          deleteRemoteFiles.set(relativePath, {
            expectedSha256: action.expectedSha256,
            ancestor,
          });
        }

        break;
      case "delete-local-dir":
        deleteLocalDirs.push(relativePath);
        break;
      case "delete-remote-dir":
        deleteRemoteDirs.push(relativePath);
        break;
      case "conflict":
        conflicts.push({
          kind: "conflict",
          relativePath,
          reason: action.reason,
          ancestor: action.ancestor,
          local: action.local,
          remote: action.remote,
        });
        break;
    }
  }

  // Pair unique unilateral delete + create of identical (sha256, executable) into renames.
  const renameLocalOps: Array<Extract<WorkspaceReconcileOp, { readonly kind: "rename-local" }>> =
    [];

  const renameRemoteOps: Array<Extract<WorkspaceReconcileOp, { readonly kind: "rename-remote" }>> =
    [];

  // Remote -> Local renames
  const localDeleteBySig = new Map<string, string[]>();

  for (const [rel, anc] of deleteLocalFiles.entries()) {
    const sig = fileSignature(anc);
    const list = localDeleteBySig.get(sig) ?? [];
    list.push(rel);
    localDeleteBySig.set(sig, list);
  }

  const pullNewBySig = new Map<
    string,
    Array<{ readonly rel: string; readonly snap: LocalMirrorFileSnapshot }>
  >();

  for (const [rel, snap] of pullFiles.entries()) {
    if (input.ancestor.has(rel) || input.local.has(rel)) continue;
    const sig = fileSignature(snap);
    const list = pullNewBySig.get(sig) ?? [];
    list.push({ rel, snap });
    pullNewBySig.set(sig, list);
  }

  for (const [sig, deletedPaths] of localDeleteBySig.entries()) {
    const createdList = pullNewBySig.get(sig);

    if (deletedPaths.length === 1 && createdList?.length === 1) {
      const fromRelativePath = deletedPaths[0]!;
      const target = createdList[0]!;
      deleteLocalFiles.delete(fromRelativePath);
      pullFiles.delete(target.rel);
      renameLocalOps.push({
        kind: "rename-local",
        fromRelativePath,
        toRelativePath: target.rel,
        remote: target.snap,
      });
    }
  }

  // Local -> Remote renames
  const remoteDeleteBySig = new Map<string, string[]>();

  for (const [rel, entry] of deleteRemoteFiles.entries()) {
    const sig = fileSignature(entry.ancestor);
    const list = remoteDeleteBySig.get(sig) ?? [];
    list.push(rel);
    remoteDeleteBySig.set(sig, list);
  }

  const pushNewBySig = new Map<
    string,
    Array<{ readonly rel: string; readonly snap: LocalMirrorFileSnapshot }>
  >();

  for (const [rel, entry] of pushFiles.entries()) {
    if (entry.expectedSha256 !== "NONE" || input.remote.has(rel)) continue;
    const sig = fileSignature(entry.local);
    const list = pushNewBySig.get(sig) ?? [];
    list.push({ rel, snap: entry.local });
    pushNewBySig.set(sig, list);
  }

  for (const [sig, deletedPaths] of remoteDeleteBySig.entries()) {
    const createdList = pushNewBySig.get(sig);

    if (deletedPaths.length === 1 && createdList?.length === 1) {
      const fromRelativePath = deletedPaths[0]!;
      const delEntry = deleteRemoteFiles.get(fromRelativePath)!;
      const target = createdList[0]!;
      deleteRemoteFiles.delete(fromRelativePath);
      pushFiles.delete(target.rel);
      renameRemoteOps.push({
        kind: "rename-remote",
        fromRelativePath,
        toRelativePath: target.rel,
        expectedFromSha256: delEntry.expectedSha256,
        local: target.snap,
      });
    }
  }

  const ops: WorkspaceReconcileOp[] = [];

  for (const relativePath of createLocalDirs.sort(sortAscPath)) {
    ops.push({ kind: "create-local-dir", relativePath });
  }

  for (const relativePath of createRemoteDirs.sort(sortAscPath)) {
    ops.push({ kind: "create-remote-dir", relativePath });
  }

  for (const op of renameLocalOps) ops.push(op);

  for (const op of renameRemoteOps) ops.push(op);

  for (const relativePath of [...pullFiles.keys()].sort()) {
    ops.push({ kind: "pull-file", relativePath, remote: pullFiles.get(relativePath)! });
  }

  for (const relativePath of [...pullSymlinks.keys()].sort()) {
    ops.push({ kind: "pull-symlink", relativePath, remote: pullSymlinks.get(relativePath)! });
  }

  for (const relativePath of [...pushFiles.keys()].sort()) {
    const entry = pushFiles.get(relativePath)!;
    ops.push({
      kind: "push-file",
      relativePath,
      expectedSha256: entry.expectedSha256,
      local: entry.local,
    });
  }

  for (const relativePath of [...pushSymlinks.keys()].sort()) {
    ops.push({ kind: "push-symlink", relativePath, local: pushSymlinks.get(relativePath)! });
  }

  for (const adv of advanceAncestors) {
    ops.push({ kind: "advance-ancestor", relativePath: adv.relativePath, entry: adv.entry });
  }

  for (const relativePath of [...deleteLocalFiles.keys()].sort()) {
    ops.push({ kind: "delete-local-file", relativePath });
  }

  for (const relativePath of deleteLocalSymlinks.sort()) {
    ops.push({ kind: "delete-local-symlink", relativePath });
  }

  for (const relativePath of [...deleteRemoteFiles.keys()].sort()) {
    const entry = deleteRemoteFiles.get(relativePath)!;
    ops.push({
      kind: "delete-remote-file",
      relativePath,
      expectedSha256: entry.expectedSha256,
    });
  }

  for (const relativePath of deleteRemoteSymlinks.sort()) {
    ops.push({ kind: "delete-remote-symlink", relativePath });
  }

  for (const relativePath of deleteLocalDirs.sort(sortDescPath)) {
    ops.push({ kind: "delete-local-dir", relativePath });
  }

  for (const relativePath of deleteRemoteDirs.sort(sortDescPath)) {
    ops.push({ kind: "delete-remote-dir", relativePath });
  }

  for (const conflict of conflicts) ops.push(conflict);

  return ops;
}
