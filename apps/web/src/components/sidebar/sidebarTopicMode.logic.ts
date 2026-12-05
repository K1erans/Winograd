import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  buildSidebarTopicList,
  type SidebarTopicListItem,
} from "@t3tools/client-runtime/state/sidebar-topic-list";

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * Topic mode's main list: the threads today's unpinned project folders would hold, in the
 * active order rather than folder order, with same-topic threads under one header.
 */
export function buildTopicModeList(input: {
  readonly activeThreads: readonly EnvironmentThreadShell[];
  readonly unpinnedFolderThreads: readonly EnvironmentThreadShell[];
  readonly collapsedTopicKeys: ReadonlySet<string>;
  readonly openThreadKey: string | null;
}) {
  const sourceKeys = new Set(input.unpinnedFolderThreads.map(keyOf));

  const items: readonly SidebarTopicListItem<EnvironmentThreadShell>[] = buildSidebarTopicList({
    threads: input.activeThreads.filter((thread) => sourceKeys.has(keyOf(thread))),
    collapsedTopicKeys: input.collapsedTopicKeys,
    openThreadKey: input.openThreadKey,
  });

  return {
    items,
    /** The threads the list took over from the unpinned folders. */
    sourceKeys,
    /** The threads the list renders, in rendered order. */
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
