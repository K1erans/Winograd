import { describe, expect, it } from "vite-plus/test";

import { threadTopicEvaluationCases } from "./cases.ts";
import { gradeTopicGroups } from "./grade.ts";

const group = (topicId: string | null, threadIds: string[], name = "Invoice export") => ({
  topicId,
  name,
  summary: "Ship the invoice export",
  threadIds,
});

describe("gradeTopicGroups", () => {
  const fixture = { expectedGroups: [{ topicId: null, threadIds: ["a", "b"] }] };

  it("passes the expected group in any thread order", () => {
    expect(gradeTopicGroups(fixture, { groups: [group(null, ["b", "a"])] })).toEqual([]);
  });

  it("fails a missing, extra or retargeted group", () => {
    expect(gradeTopicGroups(fixture, { groups: [] })).toEqual(["missing group new:a,b"]);

    expect(gradeTopicGroups(fixture, { groups: [group(null, ["a", "b", "c"])] })).toEqual([
      "missing group new:a,b",
      "unexpected group new:a,b,c",
    ]);

    expect(gradeTopicGroups(fixture, { groups: [group("topic-1", ["a", "b"])] })).toEqual([
      "missing group new:a,b",
      "unexpected group topic-1:a,b",
    ]);
  });

  it("passes an empty reply for a control", () => {
    expect(gradeTopicGroups({ expectedGroups: [] }, { groups: [] })).toEqual([]);
  });

  it("fails names and summaries that break the format rules", () => {
    const failures = gradeTopicGroups(fixture, {
      groups: [
        {
          ...group(null, ["a", "b"], "The invoice export work for billing."),
          summary: "x".repeat(100),
        },
      ],
    });

    expect(failures).toHaveLength(3);
  });
});

describe("threadTopicEvaluationCases", () => {
  it("has unique ids, and every expected id is an input id", () => {
    const ids = threadTopicEvaluationCases.map((fixture) => fixture.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const fixture of threadTopicEvaluationCases) {
      const known = new Set([...fixture.topics, ...fixture.threads].map((item) => item.id));

      for (const expected of fixture.expectedGroups) {
        for (const id of [...expected.threadIds, ...(expected.topicId ? [expected.topicId] : [])])
          expect(known.has(id), `${fixture.id}: ${id}`).toBe(true);
      }
    }
  });

  it("holds no user data", () => {
    expect(JSON.stringify(threadTopicEvaluationCases)).not.toMatch(/\/home\/(?!user)|krkea/);
  });
});
