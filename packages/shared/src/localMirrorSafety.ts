import type {
  LocalMirrorTreeMap,
  ThreeWayConflictReason,
  WorkspaceReconcileOp,
} from "./localMirrorReconcile.ts";

const LOCAL_MIRROR_ROOT_EMPTIED_MIN_ANCESTOR_FILES = 2;
const LOCAL_MIRROR_MASS_DELETE_MIN_FILES = 50;

export type LocalMirrorCircuitBreakerKind = "root-emptied" | "local-mass-delete";

export type LocalMirrorCircuitBreakerDirection = "local-to-remote" | "remote-to-local";

export type LocalMirrorConflictResolutionAction =
  | "keep-local"
  | "keep-remote"
  | "keep-modified"
  | "confirm-delete";

export interface LocalMirrorCircuitBreakerTrigger {
  readonly kind: LocalMirrorCircuitBreakerKind;
  readonly direction: LocalMirrorCircuitBreakerDirection;
  readonly ancestorFileCount: number;
  readonly deletedFileCount: number;
  readonly remainingFileCount: number;
  readonly ratio: number;
  readonly deletedPaths: readonly string[];
}

function collectFilePaths(tree: LocalMirrorTreeMap): string[] {
  const files: string[] = [];

  for (const [relativePath, entry] of tree.entries()) {
    if (entry.kind === "file") {
      files.push(relativePath);
    }
  }

  return files.sort();
}

/**
 * Evaluates mass-deletion circuit breakers against the 3-way workspace trees and planned ops:
 * - Root-emptied (`O >= 2 -> 0` files) halts sync in EITHER direction.
 * - Local -> Remote mass deletes (`> 50%` AND `> 50` files) pause for explicit confirmation.
 * - Remote -> Local branch switches / refactors (`remoteFileCount > 0`) flow freely.
 */
export function evaluateMassDeletionCircuitBreaker(input: {
  readonly ancestor: LocalMirrorTreeMap;
  readonly local: LocalMirrorTreeMap;
  readonly remote: LocalMirrorTreeMap;
  readonly ops: readonly WorkspaceReconcileOp[];
}): LocalMirrorCircuitBreakerTrigger | null {
  const ancestorFiles = collectFilePaths(input.ancestor);
  const ancestorFileCount = ancestorFiles.length;

  if (ancestorFileCount === 0) return null;

  let localFileCount = 0;

  for (const entry of input.local.values()) {
    if (entry.kind === "file") localFileCount += 1;
  }

  let remoteFileCount = 0;

  for (const entry of input.remote.values()) {
    if (entry.kind === "file") remoteFileCount += 1;
  }

  if (ancestorFileCount >= LOCAL_MIRROR_ROOT_EMPTIED_MIN_ANCESTOR_FILES && localFileCount === 0) {
    return {
      kind: "root-emptied",
      direction: "local-to-remote",
      ancestorFileCount,
      deletedFileCount: ancestorFileCount,
      remainingFileCount: 0,
      ratio: 1,
      deletedPaths: ancestorFiles,
    };
  }

  if (ancestorFileCount >= LOCAL_MIRROR_ROOT_EMPTIED_MIN_ANCESTOR_FILES && remoteFileCount === 0) {
    return {
      kind: "root-emptied",
      direction: "remote-to-local",
      ancestorFileCount,
      deletedFileCount: ancestorFileCount,
      remainingFileCount: 0,
      ratio: 1,
      deletedPaths: ancestorFiles,
    };
  }

  const deletedRemotePaths: string[] = [];

  for (const op of input.ops) {
    if (op.kind === "delete-remote-file") {
      deletedRemotePaths.push(op.relativePath);
    }
  }

  const deletedFileCount = deletedRemotePaths.length;
  const ratio = deletedFileCount / ancestorFileCount;

  if (
    deletedFileCount > LOCAL_MIRROR_MASS_DELETE_MIN_FILES &&
    deletedFileCount * 2 > ancestorFileCount
  ) {
    return {
      kind: "local-mass-delete",
      direction: "local-to-remote",
      ancestorFileCount,
      deletedFileCount,
      remainingFileCount: localFileCount,
      ratio,
      deletedPaths: deletedRemotePaths.sort(),
    };
  }

  return null;
}

/**
 * Enforces path-scoped Conflict Hold on reconciled operations: suppresses unilateral pushes, pulls,
 * deletes, and renames touching held paths while preserving `advance-ancestor` auto-convergence
 * and letting all unaffected paths keep syncing normally.
 */
export function filterHeldConflictOps(
  ops: readonly WorkspaceReconcileOp[],
  heldConflictPaths: ReadonlySet<string>,
): readonly WorkspaceReconcileOp[] {
  if (heldConflictPaths.size === 0) return ops;

  return ops.filter((op) => {
    if (op.kind === "advance-ancestor" || op.kind === "conflict") {
      return true;
    }

    if (op.kind === "rename-local" || op.kind === "rename-remote") {
      return (
        !heldConflictPaths.has(op.fromRelativePath) && !heldConflictPaths.has(op.toRelativePath)
      );
    }

    return !heldConflictPaths.has(op.relativePath);
  });
}

/**
 * Maps conflict resolution actions (`keep-local`, `keep-remote`, plus Modify-vs-Delete semantic
 * actions `keep-modified` and `confirm-delete`) onto the canonical winning side.
 */
export function normalizeConflictResolution(
  reason: ThreeWayConflictReason,
  action: LocalMirrorConflictResolutionAction,
): "keep-local" | "keep-remote" {
  if (action === "keep-local" || action === "keep-remote") {
    return action;
  }

  if (reason === "modify-delete-local") {
    // Local has the modified copy; Remote deleted the file.
    return action === "keep-modified" ? "keep-local" : "keep-remote";
  }

  if (reason === "modify-delete-remote") {
    // Remote has the modified copy; Local deleted the file.
    return action === "keep-modified" ? "keep-remote" : "keep-local";
  }

  return action === "keep-modified" ? "keep-local" : "keep-remote";
}

const BINARY_PROBE_BYTES = 8192;

export function isBinaryContent(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, BINARY_PROBE_BYTES);

  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }

  return false;
}

const MAX_LCS_LINES = 600;

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");

  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  return lines;
}

interface DiffEdit {
  readonly kind: "equal" | "del" | "add";
  readonly line: string;
}

function computeLineEdits(before: readonly string[], after: readonly string[]): DiffEdit[] {
  const n = before.length;
  const m = after.length;

  // Bounded LCS keeps diff generation fast and memory-safe for large files.
  if (n > MAX_LCS_LINES || m > MAX_LCS_LINES) {
    const edits: DiffEdit[] = [];
    let prefix = 0;

    while (prefix < n && prefix < m && before[prefix] === after[prefix]) {
      edits.push({ kind: "equal", line: before[prefix]! });
      prefix += 1;
    }

    let suffix = 0;

    while (
      n - 1 - suffix >= prefix &&
      m - 1 - suffix >= prefix &&
      before[n - 1 - suffix] === after[m - 1 - suffix]
    ) {
      suffix += 1;
    }

    for (let i = prefix; i < n - suffix; i++) {
      edits.push({ kind: "del", line: before[i]! });
    }

    for (let j = prefix; j < m - suffix; j++) {
      edits.push({ kind: "add", line: after[j]! });
    }

    for (let k = suffix - 1; k >= 0; k--) {
      edits.push({ kind: "equal", line: before[n - 1 - k]! });
    }

    return edits;
  }

  const dp = new Uint32Array((n + 1) * (m + 1));
  const width = m + 1;

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (before[i] === after[j]) {
        dp[i * width + j] = dp[(i + 1) * width + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * width + j]!;
        const right = dp[i * width + (j + 1)]!;
        dp[i * width + j] = down >= right ? down : right;
      }
    }
  }

  const edits: DiffEdit[] = [];
  let i = 0;
  let j = 0;

  while (i < n && j < m) {
    if (before[i] === after[j]) {
      edits.push({ kind: "equal", line: before[i]! });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      edits.push({ kind: "del", line: before[i]! });
      i += 1;
    } else {
      edits.push({ kind: "add", line: after[j]! });
      j += 1;
    }
  }

  while (i < n) {
    edits.push({ kind: "del", line: before[i]! });
    i += 1;
  }

  while (j < m) {
    edits.push({ kind: "add", line: after[j]! });
    j += 1;
  }

  return edits;
}

export function formatUnifiedConflictDiff(input: {
  readonly relativePath: string;
  readonly remoteText: string | null;
  readonly localText: string | null;
}): string {
  const fromHeader =
    input.remoteText === null ? "--- /dev/null" : `--- remote/${input.relativePath}`;

  const toHeader = input.localText === null ? "+++ /dev/null" : `+++ local/${input.relativePath}`;

  const before = input.remoteText === null ? [] : splitLines(input.remoteText);
  const after = input.localText === null ? [] : splitLines(input.localText);

  if (before.length === 0 && after.length === 0) {
    return `${fromHeader}\n${toHeader}\n`;
  }

  const edits = computeLineEdits(before, after);
  const hasChange = edits.some((e) => e.kind !== "equal");

  if (!hasChange) {
    return `${fromHeader}\n${toHeader}\n`;
  }

  const contextLines = 3;
  const output: string[] = [fromHeader, toHeader];

  let idx = 0;
  let beforeLine = 1;
  let afterLine = 1;

  while (idx < edits.length) {
    if (edits[idx]!.kind === "equal") {
      beforeLine += 1;
      afterLine += 1;
      idx += 1;
      continue;
    }

    const hunkStartIdx = Math.max(0, idx - contextLines);
    const leadEqualCount = idx - hunkStartIdx;
    const hunkBeforeStart = beforeLine - leadEqualCount;
    const hunkAfterStart = afterLine - leadEqualCount;

    let hunkEndIdx = idx;
    let trailingEqual = 0;

    while (hunkEndIdx < edits.length) {
      if (edits[hunkEndIdx]!.kind === "equal") {
        trailingEqual += 1;

        if (trailingEqual > contextLines * 2) {
          hunkEndIdx -= trailingEqual - contextLines;
          break;
        }
      } else {
        trailingEqual = 0;
      }

      hunkEndIdx += 1;
    }

    const hunkLines: string[] = [];
    let hunkBeforeCount = 0;
    let hunkAfterCount = 0;

    for (let k = hunkStartIdx; k < hunkEndIdx; k++) {
      const edit = edits[k]!;

      if (edit.kind === "equal") {
        hunkLines.push(` ${edit.line}`);
        hunkBeforeCount += 1;
        hunkAfterCount += 1;
      } else if (edit.kind === "del") {
        hunkLines.push(`-${edit.line}`);
        hunkBeforeCount += 1;
      } else {
        hunkLines.push(`+${edit.line}`);
        hunkAfterCount += 1;
      }
    }

    output.push(
      `@@ -${hunkBeforeCount === 0 ? 0 : hunkBeforeStart},${hunkBeforeCount} +${hunkAfterCount === 0 ? 0 : hunkAfterStart},${hunkAfterCount} @@`,
    );
    output.push(...hunkLines);

    for (let k = idx; k < hunkEndIdx; k++) {
      const edit = edits[k]!;

      if (edit.kind === "equal") {
        beforeLine += 1;
        afterLine += 1;
      } else if (edit.kind === "del") {
        beforeLine += 1;
      } else {
        afterLine += 1;
      }
    }

    idx = hunkEndIdx;
  }

  return `${output.join("\n")}\n`;
}
