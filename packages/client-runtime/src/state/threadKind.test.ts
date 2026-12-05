import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  DEFAULT_PROJECT_THREAD_KIND_FILTER,
  type ProjectThreadKindFilter,
  threadKind,
  threadMatchesKindFilter,
} from "./threadKind.ts";

const environmentId = EnvironmentId.make("local");

describe("threadKind", () => {
  it("is a Work thread once files changed and a Discussion before", () => {
    expect(threadKind({ hasChangedFiles: true, isChat: false })).toBe("work");
    expect(threadKind({ hasChangedFiles: false, isChat: false })).toBe("discussion");
  });

  it("is null for a Chat, whatever it changed", () => {
    expect(threadKind({ hasChangedFiles: true, isChat: true })).toBeNull();
    expect(threadKind({ hasChangedFiles: false, isChat: true })).toBeNull();
  });
});

describe("threadMatchesKindFilter", () => {
  const cases: ReadonlyArray<
    readonly [kind: "work" | "discussion" | null, ProjectThreadKindFilter, boolean]
  > = [
    ["work", "all", true],
    ["work", "work", true],
    ["work", "discussion", false],
    ["discussion", "all", true],
    ["discussion", "work", false],
    ["discussion", "discussion", true],
    [null, "all", true],
    [null, "work", false],
    [null, "discussion", false],
  ];

  it.each(cases)("kind %s under filter %s matches: %s", (kind, filter, expected) => {
    expect(threadMatchesKindFilter(kind, filter)).toBe(expected);
  });

  it("defaults to showing everything", () => {
    expect(DEFAULT_PROJECT_THREAD_KIND_FILTER).toBe("all");
  });
});

describe("shell mapping", () => {
  it("reads an absent hasChangedFiles as a Discussion", () => {
    const shell = presentThreadShell(environmentId, v2ThreadShell);

    expect(shell.hasChangedFiles).toBe(false);
    expect(threadKind({ hasChangedFiles: shell.hasChangedFiles, isChat: false })).toBe(
      "discussion",
    );
  });

  it("carries hasChangedFiles from the wire shell", () => {
    const shell = presentThreadShell(environmentId, { ...v2ThreadShell, hasChangedFiles: true });

    expect(shell.hasChangedFiles).toBe(true);
  });
});
