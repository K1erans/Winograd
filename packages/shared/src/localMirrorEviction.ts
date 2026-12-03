export const LOCAL_MIRROR_DEFAULT_MAX_CACHE_BYTES = 5 * 1024 * 1024 * 1024;
const SINGLE_FILE_TTL_MS = 2 * 60 * 60 * 1000;
const LOW_FREQ_MIRROR_TTL_MS = 24 * 60 * 60 * 1000;
const FREQUENT_MIRROR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SCORE_HALF_LIFE_MS = 24 * 60 * 60 * 1000;

export type LocalMirrorCacheEntryKind = "mirror" | "single-file";

export type LocalMirrorEvictionTrigger = "periodic" | "quit";

export interface LocalMirrorEvictionCandidate {
  readonly key: string;
  readonly kind: LocalMirrorCacheEntryKind;
  readonly openCount: number;
  readonly lastOpenedAt: number;
  readonly lastActivityAt: number;
  readonly sizeBytes: number;
  readonly pinned: boolean;
  readonly active: boolean;
  readonly dirty: boolean;
  readonly conflictCount: number;
  readonly remoteDeleted?: boolean | undefined;
}

export const computeEffectiveCacheCapBytes = (
  configuredCapBytes: number,
  freeDiskBytes?: number,
) => {
  const cfg =
    Number.isFinite(configuredCapBytes) && configuredCapBytes > 0
      ? Math.floor(configuredCapBytes)
      : 0;

  return freeDiskBytes === undefined || !Number.isFinite(freeDiskBytes)
    ? cfg
    : Math.min(cfg, freeDiskBytes > 0 ? Math.floor(freeDiskBytes * 0.1) : 0);
};

const idleMs = (e: LocalMirrorEvictionCandidate, now: number) =>
  Math.max(0, now - Math.max(e.lastActivityAt, e.lastOpenedAt));

export function planLocalMirrorEviction<T extends LocalMirrorEvictionCandidate>(input: {
  readonly entries: readonly T[];
  readonly nowMs: number;
  readonly configuredCapBytes: number;
  readonly freeDiskBytes?: number | undefined;
  readonly trigger?: LocalMirrorEvictionTrigger | undefined;
  readonly sweepSingleFilesOnQuit?: boolean | undefined;
  readonly autoEvict?: boolean | undefined;
}) {
  const [trigger, sweepQuit, autoEvict] = [
    input.trigger ?? "periodic",
    input.sweepSingleFilesOnQuit ?? true,
    input.autoEvict ?? true,
  ];

  const effectiveCapBytes = computeEffectiveCacheCapBytes(
    input.configuredCapBytes,
    input.freeDiskBytes,
  );

  const evictions: Array<{
    readonly entry: T;
    readonly reason: "remote-deleted" | "quit-sweep" | "ttl-expired" | "cap-exceeded";
    readonly score: number;
  }> = [];

  const protectedEntries: Array<{
    readonly entry: T;
    readonly reasons: readonly ("pinned" | "active" | "dirty" | "conflicted")[];
  }> = [];

  const candidates: Array<{ readonly entry: T; readonly score: number }> = [];

  for (const entry of input.entries) {
    const reasons: ("pinned" | "active" | "dirty" | "conflicted")[] = [];

    if (entry.pinned) reasons.push("pinned");

    if (entry.active && !(trigger === "quit" && entry.kind === "single-file"))
      reasons.push("active");

    if (entry.dirty) reasons.push("dirty");

    if (entry.conflictCount > 0) reasons.push("conflicted");

    if (reasons.length) {
      protectedEntries.push({ entry, reasons });
      continue;
    }

    const score =
      Math.max(1, entry.openCount) * 0.5 ** (idleMs(entry, input.nowMs) / SCORE_HALF_LIFE_MS);

    if (entry.remoteDeleted) evictions.push({ entry, reason: "remote-deleted", score });
    else if (trigger === "quit" && sweepQuit && entry.kind === "single-file")
      evictions.push({ entry, reason: "quit-sweep", score });
    else candidates.push({ entry, score });
  }

  let surviving = candidates;
  const protectedBytes = protectedEntries.reduce((s, p) => s + Math.max(0, p.entry.sizeBytes), 0);

  if (autoEvict) {
    surviving = [];

    for (const c of candidates) {
      const ttl =
        c.entry.kind === "single-file"
          ? SINGLE_FILE_TTL_MS
          : c.entry.openCount >= 3
            ? FREQUENT_MIRROR_TTL_MS
            : LOW_FREQ_MIRROR_TTL_MS;

      if (idleMs(c.entry, input.nowMs) >= ttl)
        evictions.push({ entry: c.entry, reason: "ttl-expired", score: c.score });
      else surviving.push(c);
    }

    let rem = protectedBytes + surviving.reduce((s, c) => s + Math.max(0, c.entry.sizeBytes), 0);

    if (rem > effectiveCapBytes) {
      const evicted = new Set<string>();

      for (const c of [...surviving].sort(
        (a, b) =>
          a.score - b.score ||
          Math.max(a.entry.lastActivityAt, a.entry.lastOpenedAt) -
            Math.max(b.entry.lastActivityAt, b.entry.lastOpenedAt) ||
          b.entry.sizeBytes - a.entry.sizeBytes ||
          a.entry.key.localeCompare(b.entry.key),
      )) {
        if (rem <= effectiveCapBytes) break;
        evictions.push({ entry: c.entry, reason: "cap-exceeded", score: c.score });
        evicted.add(c.entry.key);
        rem -= Math.max(0, c.entry.sizeBytes);
      }

      surviving = surviving.filter((c) => !evicted.has(c.entry.key));
    }
  }

  return {
    effectiveCapBytes,
    projectedBytesAfter:
      protectedBytes + surviving.reduce((s, c) => s + Math.max(0, c.entry.sizeBytes), 0),
    evictions,
    protected: protectedEntries,
  };
}
