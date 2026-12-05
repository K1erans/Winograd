import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";

type TopicBearingThread = {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly topic?:
    | { readonly id: string; readonly name: string; readonly summary: string }
    | null
    | undefined;
};

export interface SidebarTopicListInput<T extends TopicBearingThread> {
  /** The main list's visible threads, already partitioned, mode-scoped, filtered and in display order. */
  readonly threads: readonly T[];
  /** Topic keys collapsed on this device. */
  readonly collapsedTopicKeys: ReadonlySet<string>;
  /** `scopedThreadKey` of the open thread; a collapsed topic still lists it. */
  readonly openThreadKey: string | null;
}

export type SidebarTopicListItem<T> =
  | { readonly kind: "thread"; readonly thread: T }
  | {
      readonly kind: "topic";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly topicId: string;
      readonly name: string;
      readonly summary: string;
      /** Visible members in the input, whether or not they are rendered. */
      readonly count: number;
      readonly collapsed: boolean;
      /** All members when expanded; only the open thread (if a member) when collapsed. */
      readonly threads: readonly T[];
    };

export function topicListKey(environmentId: EnvironmentId, topicId: string): string {
  return `${environmentId}:${topicId}`;
}

export function buildSidebarTopicList<T extends TopicBearingThread>(
  input: SidebarTopicListInput<T>,
): readonly SidebarTopicListItem<T>[] {
  const membersByTopic = new Map<string, T[]>();

  for (const thread of input.threads) {
    if (!thread.topic) continue;

    const key = topicListKey(thread.environmentId, thread.topic.id);
    const members = membersByTopic.get(key);

    if (members) members.push(thread);
    else membersByTopic.set(key, [thread]);
  }

  const items: SidebarTopicListItem<T>[] = [];
  const placed = new Set<string>();

  for (const thread of input.threads) {
    if (!thread.topic) {
      items.push({ kind: "thread", thread });
      continue;
    }

    const key = topicListKey(thread.environmentId, thread.topic.id);
    const members = membersByTopic.get(key) ?? [thread];

    if (members.length < 2) {
      items.push({ kind: "thread", thread });
      continue;
    }

    if (placed.has(key)) continue;

    placed.add(key);

    const collapsed = input.collapsedTopicKeys.has(key);

    items.push({
      kind: "topic",
      key,
      environmentId: thread.environmentId,
      topicId: thread.topic.id,
      name: thread.topic.name,
      summary: thread.topic.summary,
      count: members.length,
      collapsed,
      threads: collapsed
        ? members.filter(
            (member) =>
              scopedThreadKey(scopeThreadRef(member.environmentId, member.id)) ===
              input.openThreadKey,
          )
        : members,
    });
  }

  return items;
}
