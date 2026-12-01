export const LOCAL_MIRROR_DEFAULT_MAX_CACHE_BYTES = 5 * 1024 * 1024 * 1024;
const LOCAL_MIRROR_MAX_FREE_DISK_RATIO = 0.1;

export const LOCAL_MIRROR_SINGLE_FILE_TTL_MS = 2 * 60 * 60 * 1000;
export const LOCAL_MIRROR_LOW_FREQ_MIRROR_TTL_MS = 24 * 60 * 60 * 1000;
export const LOCAL_MIRROR_FREQUENT_MIRROR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOCAL_MIRROR_FREQUENT_OPEN_THRESHOLD = 3;
const LOCAL_MIRROR_SCORE_HALF_LIFE_MS = 24 * 60 * 60 * 1000;

export type LocalMirrorCacheEntryKind = "mirror" | "single-file";

export type LocalMirrorEvictionReason =
  | "remote-deleted"
  | "quit-sweep"
  | "ttl-expired"
  | "cap-exceeded";

export type LocalMirrorProtectionReason = "pinned" | "active" | "dirty" | "conflicted";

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

export interface LocalMirrorEvictionTtls {
  readonly singleFileMs?: number;
  readonly lowFreqMirrorMs?: number;
  readonly frequentMirrorMs?: number;
  readonly frequentOpenThreshold?: number;
  readonly scoreHalfLifeMs?: number;
}

export interface PlanLocalMirrorEvictionInput<
  T extends LocalMirrorEvictionCandidate = LocalMirrorEvictionCandidate,
> {
  readonly entries: readonly T[];
  readonly nowMs: number;
  readonly configuredCapBytes: number;
  readonly freeDiskBytes?: number;
  readonly trigger?: LocalMirrorEvictionTrigger;
  readonly sweepSingleFilesOnQuit?: boolean;
  readonly autoEvict?: boolean;
  readonly ttls?: LocalMirrorEvictionTtls;
}

export interface PlannedLocalMirrorEviction<
  T extends LocalMirrorEvictionCandidate = LocalMirrorEvictionCandidate,
> {
  readonly entry: T;
  readonly reason: LocalMirrorEvictionReason;
  readonly score: number;
}

export interface ProtectedLocalMirrorEntry<
  T extends LocalMirrorEvictionCandidate = LocalMirrorEvictionCandidate,
> {
  readonly entry: T;
  readonly reasons: readonly LocalMirrorProtectionReason[];
}

export interface LocalMirrorEvictionPlan<
  T extends LocalMirrorEvictionCandidate = LocalMirrorEvictionCandidate,
> {
  readonly effectiveCapBytes: number;
  readonly totalBytesBefore: number;
  readonly projectedBytesAfter: number;
  readonly evictions: readonly PlannedLocalMirrorEviction<T>[];
  readonly retained: readonly T[];
  readonly protected: readonly ProtectedLocalMirrorEntry<T>[];
}

export function computeEffectiveCacheCapBytes(
  configuredCapBytes: number,
  freeDiskBytes?: number,
): number {
  const sanitizedConfigured =
    Number.isFinite(configuredCapBytes) && configuredCapBytes > 0
      ? Math.floor(configuredCapBytes)
      : 0;

  if (freeDiskBytes === undefined || !Number.isFinite(freeDiskBytes)) {
    return sanitizedConfigured;
  }

  const freeLimit =
    freeDiskBytes > 0 ? Math.floor(freeDiskBytes * LOCAL_MIRROR_MAX_FREE_DISK_RATIO) : 0;

  return Math.min(sanitizedConfigured, freeLimit);
}

function getEntryIdleMs(entry: LocalMirrorEvictionCandidate, nowMs: number): number {
  const lastTouch = Math.max(entry.lastActivityAt, entry.lastOpenedAt);

  return Math.max(0, nowMs - lastTouch);
}

export function computeDecayedFrequencyScore(
  entry: LocalMirrorEvictionCandidate,
  nowMs: number,
  halfLifeMs = LOCAL_MIRROR_SCORE_HALF_LIFE_MS,
): number {
  const safeHalfLife = halfLifeMs > 0 ? halfLifeMs : LOCAL_MIRROR_SCORE_HALF_LIFE_MS;
  const idleMs = getEntryIdleMs(entry, nowMs);
  const frequency = Math.max(1, entry.openCount);
  const decay = Math.pow(0.5, idleMs / safeHalfLife);

  return frequency * decay;
}

function getLocalMirrorProtectionReasons(
  entry: LocalMirrorEvictionCandidate,
  options?: { readonly trigger?: LocalMirrorEvictionTrigger },
): readonly LocalMirrorProtectionReason[] {
  const reasons: LocalMirrorProtectionReason[] = [];

  if (entry.pinned) reasons.push("pinned");

  // Clean Desktop quit tears down single-file watchers, so `active` only protects mirrors or non-quit sweeps.
  const ignoreActiveForQuitSingleFile = options?.trigger === "quit" && entry.kind === "single-file";

  if (entry.active && !ignoreActiveForQuitSingleFile) reasons.push("active");

  if (entry.dirty) reasons.push("dirty");

  if (entry.conflictCount > 0) reasons.push("conflicted");

  return reasons;
}

function ttlForEntry(entry: LocalMirrorEvictionCandidate, ttls?: LocalMirrorEvictionTtls): number {
  if (entry.kind === "single-file") {
    return ttls?.singleFileMs ?? LOCAL_MIRROR_SINGLE_FILE_TTL_MS;
  }

  const frequentThreshold = ttls?.frequentOpenThreshold ?? LOCAL_MIRROR_FREQUENT_OPEN_THRESHOLD;

  return entry.openCount >= frequentThreshold
    ? (ttls?.frequentMirrorMs ?? LOCAL_MIRROR_FREQUENT_MIRROR_TTL_MS)
    : (ttls?.lowFreqMirrorMs ?? LOCAL_MIRROR_LOW_FREQ_MIRROR_TTL_MS);
}

export function planLocalMirrorEviction<T extends LocalMirrorEvictionCandidate>(
  input: PlanLocalMirrorEvictionInput<T>,
): LocalMirrorEvictionPlan<T> {
  const trigger = input.trigger ?? "periodic";
  const sweepSingleFilesOnQuit = input.sweepSingleFilesOnQuit ?? true;
  const autoEvict = input.autoEvict ?? true;
  const halfLifeMs = input.ttls?.scoreHalfLifeMs ?? LOCAL_MIRROR_SCORE_HALF_LIFE_MS;

  const effectiveCapBytes = computeEffectiveCacheCapBytes(
    input.configuredCapBytes,
    input.freeDiskBytes,
  );

  let totalBytesBefore = 0;
  const evictions: PlannedLocalMirrorEviction<T>[] = [];
  const protectedEntries: ProtectedLocalMirrorEntry<T>[] = [];
  const candidates: Array<{ readonly entry: T; readonly score: number }> = [];

  for (const entry of input.entries) {
    totalBytesBefore += Math.max(0, entry.sizeBytes);

    const reasons = getLocalMirrorProtectionReasons(entry, { trigger });

    if (reasons.length > 0) {
      protectedEntries.push({ entry, reasons });
      continue;
    }

    const score = computeDecayedFrequencyScore(entry, input.nowMs, halfLifeMs);

    if (entry.remoteDeleted === true) {
      evictions.push({ entry, reason: "remote-deleted", score });
      continue;
    }

    if (trigger === "quit" && sweepSingleFilesOnQuit && entry.kind === "single-file") {
      evictions.push({ entry, reason: "quit-sweep", score });
      continue;
    }

    candidates.push({ entry, score });
  }

  let surviving: Array<{ readonly entry: T; readonly score: number }> = [];

  if (autoEvict) {
    for (const candidate of candidates) {
      const idleMs = getEntryIdleMs(candidate.entry, input.nowMs);
      const ttlMs = ttlForEntry(candidate.entry, input.ttls);

      if (idleMs >= ttlMs) {
        evictions.push({ entry: candidate.entry, reason: "ttl-expired", score: candidate.score });
      } else {
        surviving.push(candidate);
      }
    }

    let remainingBytes =
      protectedEntries.reduce((sum, item) => sum + Math.max(0, item.entry.sizeBytes), 0) +
      surviving.reduce((sum, item) => sum + Math.max(0, item.entry.sizeBytes), 0);

    if (remainingBytes > effectiveCapBytes) {
      const ranked = [...surviving].sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;

        const aTouch = Math.max(a.entry.lastActivityAt, a.entry.lastOpenedAt);
        const bTouch = Math.max(b.entry.lastActivityAt, b.entry.lastOpenedAt);

        if (aTouch !== bTouch) return aTouch - bTouch;

        if (a.entry.sizeBytes !== b.entry.sizeBytes) return b.entry.sizeBytes - a.entry.sizeBytes;

        return a.entry.key.localeCompare(b.entry.key);
      });

      const evictedKeys = new Set<string>();

      for (const candidate of ranked) {
        if (remainingBytes <= effectiveCapBytes) break;

        evictions.push({
          entry: candidate.entry,
          reason: "cap-exceeded",
          score: candidate.score,
        });
        evictedKeys.add(candidate.entry.key);
        remainingBytes -= Math.max(0, candidate.entry.sizeBytes);
      }

      surviving = surviving.filter((candidate) => !evictedKeys.has(candidate.entry.key));
    }
  } else {
    surviving = candidates;
  }

  const retained = surviving.map((candidate) => candidate.entry);

  const projectedBytesAfter =
    protectedEntries.reduce((sum, item) => sum + Math.max(0, item.entry.sizeBytes), 0) +
    retained.reduce((sum, entry) => sum + Math.max(0, entry.sizeBytes), 0);

  return {
    effectiveCapBytes,
    totalBytesBefore,
    projectedBytesAfter,
    evictions,
    retained,
    protected: protectedEntries,
  };
}
