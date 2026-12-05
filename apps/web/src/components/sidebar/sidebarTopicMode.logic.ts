import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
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
