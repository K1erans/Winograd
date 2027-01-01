import * as Schema from "effect/Schema";

import {
  DEFAULT_THREAD_LIST_FILTER,
  ThreadListFilter,
} from "@t3tools/client-runtime/state/thread-list-filter";

import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";

// Per device, like the sidebar lens.
const SIDEBAR_VIEW_FILTER_KEY = "t3code:sidebar:view-filter";
const SIDEBAR_GROUP_BY_KEY = "t3code:sidebar:group-by";
const COLLAPSED_TOPICS_KEY = "t3code:sidebar:collapsed-topics";
const EXPANDED_SUBAGENT_PARENTS_KEY = "t3code:sidebar:expanded-subagent-parents";

export const SidebarGroupBy = Schema.Literals(["topic", "project"]);

export type SidebarGroupBy = typeof SidebarGroupBy.Type;

const DEFAULT_SIDEBAR_GROUP_BY: SidebarGroupBy = "topic";

const StoredKeys = Schema.Array(Schema.String);

const NO_KEYS: readonly string[] = [];

export function useSidebarViewFilter() {
  return useLocalStorage(SIDEBAR_VIEW_FILTER_KEY, DEFAULT_THREAD_LIST_FILTER, ThreadListFilter);
}

function setSidebarViewFilter(
  next: ThreadListFilter | ((current: ThreadListFilter) => ThreadListFilter),
): void {
  writeLocalStorageValue(
    SIDEBAR_VIEW_FILTER_KEY,
    next,
    DEFAULT_THREAD_LIST_FILTER,
    ThreadListFilter,
  );
}

export function setSidebarShow(show: ThreadListFilter["show"]): void {
  setSidebarViewFilter((current) => ({ ...current, show }));
}

export function resetSidebarFilters(): void {
  setSidebarViewFilter(DEFAULT_THREAD_LIST_FILTER);
}

export function useSidebarGroupBy(browsingFolders: boolean) {
  return useLocalStorage(
    browsingFolders ? "t3code:sidebar:folder-group-by" : SIDEBAR_GROUP_BY_KEY,
    browsingFolders ? "project" : DEFAULT_SIDEBAR_GROUP_BY,
    SidebarGroupBy,
  );
}

export function setSidebarGroupBy(groupBy: SidebarGroupBy): void {
  writeLocalStorageValue(SIDEBAR_GROUP_BY_KEY, groupBy, DEFAULT_SIDEBAR_GROUP_BY, SidebarGroupBy);
}

export function useCollapsedTopicKeys() {
  const [keys, setKeys] = useLocalStorage(COLLAPSED_TOPICS_KEY, NO_KEYS, StoredKeys);

  return {
    collapsedTopicKeys: new Set(keys),
    toggleTopic: (topicKey: string) =>
      setKeys((current) =>
        current.includes(topicKey)
          ? current.filter((key) => key !== topicKey)
          : [...current, topicKey],
      ),
  };
}

/** Parents whose subagents the user opened by hand; folded is the default. */
export function useExpandedSubagentParents() {
  return useLocalStorage(EXPANDED_SUBAGENT_PARENTS_KEY, NO_KEYS, StoredKeys);
}
