import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_THREAD_LIST_FILTER,
  effectiveThreadListFilter,
  isDefaultThreadListFilter,
  ThreadListFilter,
  type ThreadListFilterFacts,
  threadListFilterNarrowsSettled,
  type ThreadListFilterThread,
  threadMatchesListFilter,
} from "./threadListFilter.ts";

const NOW = Date.parse("2026-06-10T12:00:00.000Z");
const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

function thread(overrides: Partial<ThreadListFilterThread> = {}): ThreadListFilterThread {
  return {
    environmentId: local,
    createdAt: "2026-06-10T00:00:00.000Z",
    latestRun: null,
    latestUserAuthoredMessageAt: null,
    source: {},
    ...overrides,
  };
}

const facts: ThreadListFilterFacts = {
  isChat: false,
  settled: false,
  needsYou: false,
  working: false,
};

const matches = (
  filter: Partial<ThreadListFilter>,
  input: ThreadListFilterThread = thread(),
  threadFacts: Partial<ThreadListFilterFacts> = {},
) =>
  threadMatchesListFilter(
    input,
    { ...DEFAULT_THREAD_LIST_FILTER, ...filter },
    { ...facts, ...threadFacts },
    NOW,
  );

describe("threadMatchesListFilter", () => {
  it("passes every thread with the default filter", () => {
    expect(matches({})).toBe(true);
    expect(matches({}, thread(), { isChat: true, settled: true })).toBe(true);

    expect(
      matches({}, thread({ createdAt: "2020-01-01T00:00:00.000Z" }), {
        settled: true,
      }),
    ).toBe(true);
  });

  it("splits chats from project threads", () => {
    expect(matches({ show: "chats" }, thread(), { isChat: true })).toBe(true);
    expect(matches({ show: "chats" }, thread(), { isChat: false })).toBe(false);
    expect(matches({ show: "projects" }, thread(), { isChat: true })).toBe(false);
    expect(matches({ show: "projects" }, thread(), { isChat: false })).toBe(true);
  });

  it.each([
    ["active", {}, true],
    ["active", { settled: true }, true],
    ["all", { settled: true }, true],
    ["needs-you", { needsYou: true }, true],
    ["needs-you", { working: true }, false],
    ["working", { working: true }, true],
    ["working", { needsYou: true }, false],
    ["settled", { settled: true }, true],
    ["settled", {}, false],
  ] as const)("status %s with %o matches: %s", (status, threadFacts, expected) => {
    expect(matches({ status }, thread(), threadFacts)).toBe(expected);
  });

  it("keeps threads active within the window, by their latest activity", () => {
    const old = thread({ createdAt: "2026-05-31T12:00:00.000Z" });
    expect(matches({ lastActivity: "1d" }, old)).toBe(false);
    expect(matches({ lastActivity: "7d" }, old)).toBe(false);
    expect(matches({ lastActivity: "30d" }, old)).toBe(true);

    const sentToToday = thread({
      createdAt: "2026-05-31T12:00:00.000Z",
      latestUserAuthoredMessageAt: "2026-06-10T06:00:00.000Z",
    });

    expect(matches({ lastActivity: "1d" }, sentToToday)).toBe(true);
  });

  it("narrows to one environment", () => {
    expect(matches({ environmentId: local })).toBe(true);
    expect(matches({ environmentId: remote })).toBe(false);
  });

  it("hides threads a scheduled task started", () => {
    const scheduled = thread({ source: { scheduledTaskId: ScheduledTaskId.make("task-1") } });
    expect(matches({ scheduledRuns: "hidden" }, scheduled)).toBe(false);
    expect(matches({ scheduledRuns: "hidden" })).toBe(true);
    expect(matches({ scheduledRuns: "shown" }, scheduled)).toBe(true);
  });
});

describe("threadListFilterNarrowsSettled", () => {
  it.each([
    [{}, false],
    [{ status: "settled" }, false],
    [{ status: "all" }, false],
    [{ status: "needs-you" }, true],
    [{ status: "working" }, true],
    [{ show: "chats" }, true],
    [{ lastActivity: "7d" }, true],
    [{ environmentId: local }, true],
    [{ scheduledRuns: "hidden" }, true],
  ] as const)("%o narrows settled threads: %s", (filter, expected) => {
    expect(threadListFilterNarrowsSettled({ ...DEFAULT_THREAD_LIST_FILTER, ...filter })).toBe(
      expected,
    );
  });
});

describe("effectiveThreadListFilter", () => {
  const filter = { ...DEFAULT_THREAD_LIST_FILTER, environmentId: remote };

  it("keeps a machine choice while that machine is one of several", () => {
    expect(effectiveThreadListFilter(filter, [local, remote])).toBe(filter);
  });

  it("drops a machine choice once the machine is gone or alone", () => {
    expect(effectiveThreadListFilter(filter, [local, EnvironmentId.make("other")])).toEqual(
      DEFAULT_THREAD_LIST_FILTER,
    );
    expect(effectiveThreadListFilter(filter, [remote])).toEqual(DEFAULT_THREAD_LIST_FILTER);
  });
});

describe("ThreadListFilter", () => {
  const decode = Schema.decodeUnknownSync(ThreadListFilter);

  it("reads missing keys as their defaults", () => {
    expect(decode({})).toEqual(DEFAULT_THREAD_LIST_FILTER);
    expect(decode({ show: "chats" })).toEqual({ ...DEFAULT_THREAD_LIST_FILTER, show: "chats" });
  });

  it("knows the default", () => {
    expect(isDefaultThreadListFilter(DEFAULT_THREAD_LIST_FILTER)).toBe(true);

    expect(isDefaultThreadListFilter({ ...DEFAULT_THREAD_LIST_FILTER, status: "all" })).toBe(false);
  });
});
