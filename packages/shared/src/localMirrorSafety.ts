import type {
  LocalMirrorTreeMap,
  ThreeWayConflictReason,
  WorkspaceReconcileOp,
} from "./localMirrorReconcile.ts";

export interface LocalMirrorCircuitBreakerTrigger {
  readonly kind: "root-emptied" | "local-mass-delete";
  readonly direction: "local-to-remote" | "remote-to-local";
  readonly ancestorFileCount: number;
  readonly deletedFileCount: number;
  readonly remainingFileCount: number;
  readonly ratio: number;
  readonly deletedPaths: readonly string[];
}

export function evaluateMassDeletionCircuitBreaker(input: {
  readonly ancestor: LocalMirrorTreeMap;
  readonly local: LocalMirrorTreeMap;
  readonly remote: LocalMirrorTreeMap;
  readonly ops: readonly WorkspaceReconcileOp[];
}): LocalMirrorCircuitBreakerTrigger | null {
  const ancFiles = [...input.ancestor.entries()]
    .flatMap(([p, e]) => (e.kind === "file" ? [p] : []))
    .sort();

  if (!ancFiles.length) return null;
  const count = (t: LocalMirrorTreeMap) => [...t.values()].filter((e) => e.kind === "file").length;
  const [localCount, remoteCount] = [count(input.local), count(input.remote)];

  if (ancFiles.length >= 2 && (localCount === 0 || remoteCount === 0))
    return {
      kind: "root-emptied",
      direction: localCount === 0 ? "local-to-remote" : "remote-to-local",
      ancestorFileCount: ancFiles.length,
      deletedFileCount: ancFiles.length,
      remainingFileCount: 0,
      ratio: 1,
      deletedPaths: ancFiles,
    };

  const delPaths = input.ops
    .flatMap((o) => (o.kind === "delete-remote-file" ? [o.relativePath] : []))
    .sort();

  return delPaths.length > 50 && delPaths.length * 2 > ancFiles.length
    ? {
        kind: "local-mass-delete",
        direction: "local-to-remote",
        ancestorFileCount: ancFiles.length,
        deletedFileCount: delPaths.length,
        remainingFileCount: localCount,
        ratio: delPaths.length / ancFiles.length,
        deletedPaths: delPaths,
      }
    : null;
}

export const normalizeConflictResolution = (
  reason: ThreeWayConflictReason,
  action: "keep-local" | "keep-remote" | "keep-modified" | "confirm-delete",
): "keep-local" | "keep-remote" =>
  action === "keep-local" || action === "keep-remote"
    ? action
    : (reason === "modify-delete-remote") === (action === "keep-modified")
      ? "keep-remote"
      : "keep-local";

export const isBinaryContent = (bytes: Uint8Array) => bytes.subarray(0, 8192).includes(0);

const splitLines = (t: string | null) =>
  !t ? [] : t.endsWith("\n") ? t.slice(0, -1).split("\n") : t.split("\n");

export function formatUnifiedConflictDiff(input: {
  readonly relativePath: string;
  readonly remoteText: string | null;
  readonly localText: string | null;
}): string {
  const [from, to] = [
    input.remoteText === null ? "--- /dev/null" : `--- remote/${input.relativePath}`,
    input.localText === null ? "+++ /dev/null" : `+++ local/${input.relativePath}`,
  ];

  const [before, after] = [splitLines(input.remoteText), splitLines(input.localText)];
  const [n, m] = [before.length, after.length];
  let [pre, suf] = [0, 0];

  while (pre < n && pre < m && before[pre] === after[pre]) pre += 1;

  while (n - 1 - suf >= pre && m - 1 - suf >= pre && before[n - 1 - suf] === after[m - 1 - suf])
    suf += 1;

  if (pre + suf === n && n === m) return `${from}\n${to}\n`;
  const [sB, sA] = [Math.max(0, pre - 3), Math.max(0, pre - 3)];
  const [eB, eA] = [Math.min(n, n - suf + 3), Math.min(m, m - suf + 3)];

  const hunk = [
    ...before.slice(sB, pre).map((l) => ` ${l}`),
    ...before.slice(pre, n - suf).map((l) => `-${l}`),
    ...after.slice(pre, m - suf).map((l) => `+${l}`),
    ...before.slice(n - suf, eB).map((l) => ` ${l}`),
  ];

  const [bCnt, aCnt] = [eB - sB, eA - sA];

  return `${[from, to, `@@ -${bCnt ? sB + 1 : 0},${bCnt} +${aCnt ? sA + 1 : 0},${aCnt} @@`, ...hunk].join("\n")}\n`;
}
