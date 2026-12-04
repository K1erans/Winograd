import { describe, expect, it } from "vite-plus/test";

import {
  bucketSidebarThreads,
  mostUrgentDot,
  nestSidebarThreadsByBranch,
  rolledUpDot,
  sidebarAttentionProjects,
} from "./sidebarView.logic";

const thread = (title: string, createdAt: string, sentAt: string | null = null) => ({
  title,
  createdAt,
  latestRun: null,
  latestUserAuthoredMessageAt: sentAt,
});

describe("roll-up", () => {
  it("picks the most urgent dot", () => {
    expect(mostUrgentDot(["working", null, "unread", "failed"])).toBe("failed");
    expect(mostUrgentDot([null, undefined])).toBeNull();
  });

  it("shows everything folded and only needs-you open", () => {
    expect(rolledUpDot("working", false)).toBe("working");
    expect(rolledUpDot("working", true)).toBeNull();
    expect(rolledUpDot("attention", true)).toBe("attention");
  });
});

describe("bucketSidebarThreads", () => {
  it("keeps a fixed order and drops empty buckets", () => {
    const buckets = bucketSidebarThreads([{ k: "b" }, { k: "a" }, { k: "b" }], (x) => x.k, [
      "a",
      "c",
      "b",
    ]);

    expect(buckets.map((bucket) => [bucket.key, bucket.threads.length])).toEqual([
      ["a", 1],
      ["b", 2],
    ]);
  });
});

describe("nestSidebarThreadsByBranch", () => {
  it("puts every branched thread under its branch line, placed at the first thread", () => {
    const items = nestSidebarThreadsByBranch([
      { id: 1, branch: "main" },
      { id: 2, branch: "feat" },
      { id: 3, branch: null },
      { id: 4, branch: "feat" },
      { id: 5, branch: "fix" },
    ]);

    expect(
      items.map((item) =>
        item.kind === "thread"
          ? item.thread.id
          : `${item.branch}:${item.threads.map((t) => t.id).join(",")}`,
      ),
    ).toEqual(["main:1", "feat:2,4", 3, "fix:5"]);
  });
});

describe("sidebarAttentionProjects", () => {
  it("ranks projects by their most urgent live thread", () => {
    const recent = thread("recent", "2026-01-05T00:00:00Z");
    const old = thread("old", "2026-01-01T00:00:00Z");

    const projects = sidebarAttentionProjects([
      { projectKey: "a", section: "active", dot: "unread", thread: old },
      { projectKey: "a", section: "active", dot: "unread", thread: recent },
      { projectKey: "b", section: "working", dot: "attention", thread: old },
      { projectKey: "c", section: "snoozed", dot: "failed", thread: old },
      { projectKey: "d", section: "active", dot: null, thread: old },
      { projectKey: "e", section: "working", dot: "working", thread: recent },
    ]);

    expect(projects.map((p) => [p.projectKey, p.dot, p.thread.title])).toEqual([
      ["b", "attention", "old"],
      ["a", "unread", "recent"],
    ]);
  });
});
