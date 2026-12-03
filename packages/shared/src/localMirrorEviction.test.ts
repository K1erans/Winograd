import { describe, expect, it } from "vite-plus/test";
import * as E from "./localMirrorEviction.ts";

const [HR, MB] = [3_600_000, 1024 * 1024];
const [DAY, GB, NOW] = [24 * HR, 1024 * MB, 1_800_000_000_000];

const c = (
  key: string,
  ageMs: number,
  o: Partial<E.LocalMirrorEvictionCandidate> = {},
): E.LocalMirrorEvictionCandidate => ({
  key,
  kind: "mirror",
  openCount: 1,
  lastOpenedAt: NOW - ageMs,
  lastActivityAt: NOW - ageMs,
  sizeBytes: 100 * MB,
  pinned: false,
  active: false,
  dirty: false,
  conflictCount: 0,
  remoteDeleted: false,
  ...o,
});

const plan = (
  entries: E.LocalMirrorEvictionCandidate[],
  extra?: Partial<Parameters<typeof E.planLocalMirrorEviction>[0]>,
) =>
  E.planLocalMirrorEviction({
    nowMs: NOW,
    configuredCapBytes: 5 * GB,
    freeDiskBytes: 200 * GB,
    entries,
    ...extra,
  });

describe("localMirrorEviction", () => {
  it("clamps caps, enforces TTLs/quit-sweep/protection, and ranks by decayed score", () => {
    expect([
      E.computeEffectiveCacheCapBytes(5 * GB),
      E.computeEffectiveCacheCapBytes(5 * GB, 20 * GB),
      E.computeEffectiveCacheCapBytes(-1, 100 * GB),
    ]).toEqual([5 * GB, 2 * GB, 0]);

    expect(
      plan([
        c("sf-k", 2 * HR - 1, { kind: "single-file" }),
        c("sf-e", 2 * HR, { kind: "single-file" }),
        c("lo-e", 24 * HR, { openCount: 2 }),
        c("fr-e", 7 * DAY, { openCount: 3 }),
        c("del", 1000, { openCount: 10, remoteDeleted: true }),
      ]).evictions.map((e) => [e.entry.key, e.reason]),
    ).toEqual([
      ["del", "remote-deleted"],
      ["sf-e", "ttl-expired"],
      ["lo-e", "ttl-expired"],
      ["fr-e", "ttl-expired"],
    ]);

    const quit = plan(
      [
        c("sf-ok", 1000, { kind: "single-file", active: true }),
        c("sf-d", 1000, { kind: "single-file", dirty: true }),
      ],
      { trigger: "quit" },
    );

    expect([
      quit.evictions.map((e) => e.entry.key),
      quit.protected.map((p) => p.entry.key),
    ]).toEqual([["sf-ok"], ["sf-d"]]);

    const prot = plan(
      [
        c("p", 30 * DAY, { pinned: true }),
        c("a", 30 * DAY, { active: true }),
        c("d", 30 * DAY, { dirty: true }),
        c("c", 30 * DAY, { conflictCount: 1 }),
        c("v", 1000),
      ],
      { configuredCapBytes: 0, freeDiskBytes: 0 },
    );

    expect([
      prot.evictions.map((e) => e.entry.key),
      prot.protected.map((p) => p.entry.key),
    ]).toEqual([["v"], ["p", "a", "d", "c"]]);

    const cap = plan(
      [
        c("hi-r", 2 * HR, { openCount: 12, sizeBytes: 400 * MB }),
        c("md-r", 3 * HR, { openCount: 5, sizeBytes: 400 * MB }),
        c("hi-s", 4 * DAY, { openCount: 10, sizeBytes: 400 * MB }),
        c("lo-s", 3 * DAY, { openCount: 3, sizeBytes: 400 * MB }),
      ],
      { freeDiskBytes: 10 * GB },
    );

    expect([
      cap.effectiveCapBytes,
      cap.evictions.map((e) => e.entry.key),
      cap.projectedBytesAfter,
    ]).toEqual([GB, ["lo-s", "hi-s"], 800 * MB]);
  });
});
