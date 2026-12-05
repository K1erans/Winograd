import type { ThreadTopicGroupingResult } from "@t3tools/provider-core/server/textGeneration";

import type { TopicEvaluationCase } from "./cases.ts";

const MAX_NAME_WORDS = 4;
const MAX_SUMMARY_LENGTH = 100;

const groupKey = (group: { topicId: string | null; threadIds: ReadonlyArray<string> }) =>
  `${group.topicId ?? "new"}:${[...group.threadIds].toSorted().join(",")}`;

/** Lists why a reply misses the case's expected groups or the prompt's format rules; empty means it passes. */
export function gradeTopicGroups(
  fixture: Pick<TopicEvaluationCase, "expectedGroups">,
  reply: ThreadTopicGroupingResult,
): string[] {
  const failures: string[] = [];
  const expected = new Set(fixture.expectedGroups.map(groupKey));
  const actual = new Set(reply.groups.map(groupKey));

  for (const key of expected) if (!actual.has(key)) failures.push(`missing group ${key}`);

  for (const key of actual) if (!expected.has(key)) failures.push(`unexpected group ${key}`);

  for (const group of reply.groups) {
    const words = group.name.trim().split(/\s+/).filter(Boolean).length;

    if (words < 1 || words > MAX_NAME_WORDS)
      failures.push(`name "${group.name}" is not 1-${MAX_NAME_WORDS} words`);

    if (/[.!?:;,]$/.test(group.name.trim()))
      failures.push(`name "${group.name}" ends in punctuation`);

    if (group.summary.length >= MAX_SUMMARY_LENGTH)
      failures.push(`summary for "${group.name}" is ${group.summary.length} characters`);
  }

  return failures;
}
