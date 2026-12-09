import { type CollisionDetection, pointerWithin } from "@dnd-kit/core";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type EnvironmentId,
  type ThreadId,
  type ThreadTopicJoinInput,
  TOPIC_NAME_MAX_LENGTH,
  type TopicId,
} from "@t3tools/contracts";
import {
  buildSidebarTopicList,
  type SidebarTopicListItem,
} from "@t3tools/client-runtime/state/sidebar-topic-list";

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

export function buildTopicModeList(input: {
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly unpinnedFolderThreads: readonly EnvironmentThreadShell[];
  readonly collapsedTopicKeys: ReadonlySet<string>;
  readonly openThreadKey: string | null;
}) {
  const keys = new Map<EnvironmentThreadShell, string>();

  const keyOnce = (thread: EnvironmentThreadShell) => {
    const known = keys.get(thread);

    if (known !== undefined) return known;

    const key = keyOf(thread);
    keys.set(thread, key);

    return key;
  };

  const sourceKeys = new Set(input.unpinnedFolderThreads.map(keyOnce));

  const items: readonly SidebarTopicListItem<EnvironmentThreadShell>[] = buildSidebarTopicList({
    threads: input.activeThreads.filter((thread) => sourceKeys.has(keyOnce(thread))),
    collapsedTopicKeys: input.collapsedTopicKeys,
    openThreadKey: input.openThreadKey,
  });

  return {
    items,
    sourceKeys,
    renderedThreads: items.flatMap((item) =>
      item.kind === "thread" ? [item.thread] : item.threads,
    ),
  };
}

export const NO_TOPIC_MODE_LIST: ReturnType<typeof buildTopicModeList> = {
  items: [],
  sourceKeys: new Set(),
  renderedThreads: [],
};

type TopicModeItems = ReturnType<typeof buildTopicModeList>["items"];

export function sidebarTopicDropId(topicKey: string) {
  return `sidebar-topic-drop:${topicKey}`;
}

type TopicDropTarget =
  | {
      readonly kind: "thread";
      readonly thread: EnvironmentThreadShell;
      readonly topicId: TopicId | null;
    }
  | { readonly kind: "topic"; readonly environmentId: EnvironmentId; readonly topicId: TopicId };

export type TopicDropPlan =
  | { readonly kind: "none" }
  | {
      readonly kind: "join";
      readonly environmentId: EnvironmentId;
      readonly input: ThreadTopicJoinInput;
    }
  | {
      readonly kind: "create";
      readonly environmentId: EnvironmentId;
      readonly threadIds: readonly [ThreadId, ThreadId];
      /** The target's title, as a starting name the user confirms or edits. */
      readonly name: string;
    };

const NO_TOPIC_DROP: TopicDropPlan = { kind: "none" };

// Whole characters only, within the schema's UTF-16 length limit.
function clampTopicName(title: string) {
  let name = "";

  for (const char of title.trim()) {
    if (name.length + char.length > TOPIC_NAME_MAX_LENGTH) break;
    name += char;
  }

  return name.trim();
}

function findTopicDropTarget(items: TopicModeItems, id: string): TopicDropTarget | null {
  for (const item of items) {
    if (item.kind === "thread") {
      if (keyOf(item.thread) === id) {
        // A lone row may still carry a topic whose other members a filter hides.
        return { kind: "thread", thread: item.thread, topicId: item.thread.topic?.id ?? null };
      }

      continue;
    }

    if (sidebarTopicDropId(item.key) === id) {
      return { kind: "topic", environmentId: item.environmentId, topicId: item.topicId };
    }

    const member = item.threads.find((thread) => keyOf(thread) === id);

    if (member) return { kind: "thread", thread: member, topicId: item.topicId };
  }

  return null;
}

export function planTopicDrop(
  items: TopicModeItems,
  activeKey: string,
  overId: string,
): TopicDropPlan {
  const dragged = findTopicDropTarget(items, activeKey);
  const target = findTopicDropTarget(items, overId);

  if (dragged?.kind !== "thread" || target === null) return NO_TOPIC_DROP;

  const environmentId =
    target.kind === "topic" ? target.environmentId : target.thread.environmentId;

  if (environmentId !== dragged.thread.environmentId || activeKey === overId) return NO_TOPIC_DROP;

  if (target.topicId !== null) {
    return target.topicId === dragged.topicId
      ? NO_TOPIC_DROP
      : {
          kind: "join",
          environmentId,
          input: { threadId: dragged.thread.id, topicId: target.topicId },
        };
  }

  if (target.kind !== "thread") return NO_TOPIC_DROP;

  return {
    kind: "create",
    environmentId,
    threadIds: [dragged.thread.id, target.thread.id],
    name: clampTopicName(target.thread.title),
  };
}

/** Targets the row or header under the pointer, and only one a drop would change; null when `activeKey` is not in the list. */
export function createTopicDropCollisionDetection(
  items: TopicModeItems,
  activeKey: string,
): CollisionDetection | null {
  if (findTopicDropTarget(items, activeKey)?.kind !== "thread") return null;
  const validity = new Map<string, boolean>();

  return (args) =>
    pointerWithin(args).filter((collision) => {
      const id = String(collision.id);
      const valid = validity.get(id) ?? planTopicDrop(items, activeKey, id).kind !== "none";
      validity.set(id, valid);

      return valid;
    });
}
