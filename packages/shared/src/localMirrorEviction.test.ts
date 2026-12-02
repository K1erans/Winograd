import { describe, expect, it } from "vite-plus/test";

import {
  LOCAL_MIRROR_DEFAULT_MAX_CACHE_BYTES,
  LOCAL_MIRROR_FREQUENT_MIRROR_TTL_MS,
  LOCAL_MIRROR_LOW_FREQ_MIRROR_TTL_MS,
  LOCAL_MIRROR_SINGLE_FILE_TTL_MS,
  computeDecayedFrequencyScore,
  computeEffectiveCacheCapBytes,
  planLocalMirrorEviction,
  type LocalMirrorEvictionCandidate,
} from "./localMirrorEviction.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;
const NOW = 1_800_000_000_000;

function makeCandidate(
  overrides: Partial<LocalMirrorEvictionCandidate> & { readonly key: string },
): LocalMirrorEvictionCandidate {
  return {
    kind: "mirror",
    openCount: 1,
    lastOpenedAt: NOW - HOUR_MS,
    lastActivityAt: NOW - HOUR_MS,
    sizeBytes: 100 * MB,
    pinned: false,
    active: false,
    dirty: false,
    conflictCount: 0,
    remoteDeleted: false,
    ...overrides,
  };
}

describe("localMirrorEviction", () => {
  it("defaults to 5 GB and auto-clamps configured cap to at most 10% of free SSD space", () => {
    expect(LOCAL_MIRROR_DEFAULT_MAX_CACHE_BYTES).toBe(5 * GB);
    expect(computeEffectiveCacheCapBytes(5 * GB)).toBe(5 * GB);
    expect(computeEffectiveCacheCapBytes(5 * GB, 100 * GB)).toBe(5 * GB);
    expect(computeEffectiveCacheCapBytes(5 * GB, 20 * GB)).toBe(2 * GB);
    expect(computeEffectiveCacheCapBytes(10 * GB, 30 * GB)).toBe(3 * GB);
    expect(computeEffectiveCacheCapBytes(5 * GB, 0)).toBe(0);
    expect(computeEffectiveCacheCapBytes(-100, 100 * GB)).toBe(0);
  });

  it("enforces exact 2h / 24h / 7d TTL boundaries and immediate remote-deleted eviction", () => {
    expect(LOCAL_MIRROR_SINGLE_FILE_TTL_MS).toBe(2 * HOUR_MS);
    expect(LOCAL_MIRROR_LOW_FREQ_MIRROR_TTL_MS).toBe(24 * HOUR_MS);
    expect(LOCAL_MIRROR_FREQUENT_MIRROR_TTL_MS).toBe(7 * DAY_MS);

    const plan = planLocalMirrorEviction({
      nowMs: NOW,
      configuredCapBytes: 5 * GB,
      freeDiskBytes: 200 * GB,
      entries: [
        // Single-file: 1ms shy of 2h stays; exact 2h evicts
        makeCandidate({
          key: "sf-keep",
          kind: "single-file",
          lastOpenedAt: NOW - (2 * HOUR_MS - 1),
          lastActivityAt: NOW - (2 * HOUR_MS - 1),
        }),
        makeCandidate({
          key: "sf-evict",
          kind: "single-file",
          lastOpenedAt: NOW - 2 * HOUR_MS,
          lastActivityAt: NOW - 2 * HOUR_MS,
        }),
        // Low-frequency mirror (2 opens): 1ms shy of 24h stays; exact 24h evicts
        makeCandidate({
          key: "low-keep",
          openCount: 2,
          lastOpenedAt: NOW - (24 * HOUR_MS - 1),
          lastActivityAt: NOW - (24 * HOUR_MS - 1),
        }),
        makeCandidate({
          key: "low-evict",
          openCount: 2,
          lastOpenedAt: NOW - 24 * HOUR_MS,
          lastActivityAt: NOW - 24 * HOUR_MS,
        }),
        // Frequent mirror (3 opens): 1ms shy of 7d stays; exact 7d evicts
        makeCandidate({
          key: "freq-keep",
          openCount: 3,
          lastOpenedAt: NOW - (7 * DAY_MS - 1),
          lastActivityAt: NOW - (7 * DAY_MS - 1),
        }),
        makeCandidate({
          key: "freq-evict",
          openCount: 3,
          lastOpenedAt: NOW - 7 * DAY_MS,
          lastActivityAt: NOW - 7 * DAY_MS,
        }),
        // Fresh mirror whose remote worktree was deleted/archived evicts immediately
        makeCandidate({
          key: "wt-deleted",
          openCount: 10,
          lastOpenedAt: NOW - 1000,
          lastActivityAt: NOW - 1000,
          remoteDeleted: true,
        }),
      ],
    });

    expect(plan.evictions.map((e) => [e.entry.key, e.reason])).toEqual([
      ["wt-deleted", "remote-deleted"],
      ["sf-evict", "ttl-expired"],
      ["low-evict", "ttl-expired"],
      ["freq-evict", "ttl-expired"],
    ]);
    expect(plan.retained.map((e) => e.key)).toEqual(["sf-keep", "low-keep", "freq-keep"]);
  });

  it("sweeps clean On-Demand Local Files on clean Desktop quit while keeping clean mirrors within TTL", () => {
    const plan = planLocalMirrorEviction({
      nowMs: NOW,
      configuredCapBytes: 5 * GB,
      freeDiskBytes: 200 * GB,
      trigger: "quit",
      entries: [
        makeCandidate({
          key: "sf-clean-active",
          kind: "single-file",
          active: true,
          lastOpenedAt: NOW - 1000,
          lastActivityAt: NOW - 1000,
        }),
        makeCandidate({
          key: "sf-dirty",
          kind: "single-file",
          dirty: true,
          lastOpenedAt: NOW - 1000,
          lastActivityAt: NOW - 1000,
        }),
        makeCandidate({
          key: "mirror-fresh",
          kind: "mirror",
          lastOpenedAt: NOW - 1000,
          lastActivityAt: NOW - 1000,
        }),
      ],
    });

    expect(plan.evictions.map((e) => [e.entry.key, e.reason])).toEqual([
      ["sf-clean-active", "quit-sweep"],
    ]);
    expect(plan.retained.map((e) => e.key)).toEqual(["mirror-fresh"]);
    expect(plan.protected.map((p) => [p.entry.key, p.reasons])).toEqual([["sf-dirty", ["dirty"]]]);
  });

  it("never evicts pinned, actively watched, dirty, or conflicted entries even under TTL, remote deletion, or zero cap", () => {
    const plan = planLocalMirrorEviction({
      nowMs: NOW,
      configuredCapBytes: 0,
      freeDiskBytes: 0,
      entries: [
        makeCandidate({
          key: "pinned",
          pinned: true,
          lastOpenedAt: NOW - 30 * DAY_MS,
          lastActivityAt: NOW - 30 * DAY_MS,
          remoteDeleted: true,
        }),
        makeCandidate({
          key: "active",
          active: true,
          lastOpenedAt: NOW - 30 * DAY_MS,
          lastActivityAt: NOW - 30 * DAY_MS,
          remoteDeleted: true,
        }),
        makeCandidate({
          key: "dirty",
          dirty: true,
          lastOpenedAt: NOW - 30 * DAY_MS,
          lastActivityAt: NOW - 30 * DAY_MS,
          remoteDeleted: true,
        }),
        makeCandidate({
          key: "conflicted",
          conflictCount: 2,
          lastOpenedAt: NOW - 30 * DAY_MS,
          lastActivityAt: NOW - 30 * DAY_MS,
          remoteDeleted: true,
        }),
        makeCandidate({
          key: "clean-victim",
          sizeBytes: 50 * MB,
          lastOpenedAt: NOW - 1000,
          lastActivityAt: NOW - 1000,
        }),
      ],
    });

    expect(plan.evictions.map((e) => [e.entry.key, e.reason])).toEqual([
      ["clean-victim", "cap-exceeded"],
    ]);
    expect(plan.protected.map((p) => [p.entry.key, p.reasons])).toEqual([
      ["pinned", ["pinned"]],
      ["active", ["active"]],
      ["dirty", ["dirty"]],
      ["conflicted", ["conflicted"]],
    ]);
    expect(plan.projectedBytesAfter).toBe(400 * MB);
  });

  it("evicts frequent mirrors early under cap pressure by lowest decayed frequency × recency score", () => {
    // Cap = 1 GB (10% of 10 GB free disk)
    // Total = 1.6 GB across 4 frequent mirrors (400 MB each) -> must evict 2 lowest-scoring to reach <= 1 GB (800 MB)
    const highFreqRecent = makeCandidate({
      key: "high-recent",
      openCount: 12,
      lastOpenedAt: NOW - 2 * HOUR_MS,
      lastActivityAt: NOW - 2 * HOUR_MS,
      sizeBytes: 400 * MB,
    });

    const medFreqRecent = makeCandidate({
      key: "med-recent",
      openCount: 5,
      lastOpenedAt: NOW - 3 * HOUR_MS,
      lastActivityAt: NOW - 3 * HOUR_MS,
      sizeBytes: 400 * MB,
    });

    const highFreqStale = makeCandidate({
      key: "high-stale",
      openCount: 10,
      lastOpenedAt: NOW - 4 * DAY_MS,
      lastActivityAt: NOW - 4 * DAY_MS,
      sizeBytes: 400 * MB,
    });

    const lowFreqStale = makeCandidate({
      key: "low-stale",
      openCount: 3,
      lastOpenedAt: NOW - 3 * DAY_MS,
      lastActivityAt: NOW - 3 * DAY_MS,
      sizeBytes: 400 * MB,
    });

    // Expected decayed scores: low-stale=0.375, high-stale=0.625, med-recent~=4.585, high-recent~=11.326.
    expect(computeDecayedFrequencyScore(lowFreqStale, NOW)).toBeCloseTo(0.375, 5);
    expect(computeDecayedFrequencyScore(highFreqStale, NOW)).toBeCloseTo(0.625, 5);
    expect(computeDecayedFrequencyScore(medFreqRecent, NOW)).toBeGreaterThan(
      computeDecayedFrequencyScore(highFreqStale, NOW),
    );
    expect(computeDecayedFrequencyScore(highFreqRecent, NOW)).toBeGreaterThan(
      computeDecayedFrequencyScore(medFreqRecent, NOW),
    );

    const plan = planLocalMirrorEviction({
      nowMs: NOW,
      configuredCapBytes: 5 * GB,
      freeDiskBytes: 10 * GB, // clamps cap to 1 GB
      entries: [highFreqRecent, medFreqRecent, highFreqStale, lowFreqStale],
    });

    expect(plan.effectiveCapBytes).toBe(1 * GB);
    expect(plan.evictions.map((e) => [e.entry.key, e.reason])).toEqual([
      ["low-stale", "cap-exceeded"],
      ["high-stale", "cap-exceeded"],
    ]);
    expect(plan.retained.map((e) => e.key)).toEqual(["high-recent", "med-recent"]);
    expect(plan.projectedBytesAfter).toBe(800 * MB);
  });
});
