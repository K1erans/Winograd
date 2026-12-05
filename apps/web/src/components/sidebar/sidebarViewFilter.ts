import {
  DEFAULT_THREAD_LIST_FILTER,
  ThreadListFilter,
} from "@t3tools/client-runtime/state/thread-list-filter";
import { Schema } from "effect";

import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";

// Per device, like the sidebar lens.
const SIDEBAR_VIEW_FILTER_KEY = "t3code:sidebar:view-filter";
const SIDEBAR_MODE_KEY = "t3code:sidebar:mode";
const SIDEBAR_GROUP_BY_KEY = "t3code:sidebar:group-by";
const COLLAPSED_TOPICS_KEY = "t3code:sidebar:collapsed-topics";

/** Chat lists threads without a project; Work lists threads in a project. Not a filter. */
export const SidebarMode = Schema.Literals(["chat", "work"]);

export type SidebarMode = typeof SidebarMode.Type;

const DEFAULT_SIDEBAR_MODE: SidebarMode = "work";

/** Topic collapses same-goal threads under one header; Project keeps a folder per project. Not a filter. */
export const SidebarGroupBy = Schema.Literals(["topic", "project"]);

export type SidebarGroupBy = typeof SidebarGroupBy.Type;

const DEFAULT_SIDEBAR_GROUP_BY: SidebarGroupBy = "topic";

const CollapsedTopicKeys = Schema.Array(Schema.String);

const NO_COLLAPSED_TOPIC_KEYS: readonly string[] = [];

export function useSidebarViewFilter() {
  return useLocalStorage(SIDEBAR_VIEW_FILTER_KEY, DEFAULT_THREAD_LIST_FILTER, ThreadListFilter);
}

export function resetSidebarFilters(): void {
  writeLocalStorageValue(
    SIDEBAR_VIEW_FILTER_KEY,
    DEFAULT_THREAD_LIST_FILTER,
    DEFAULT_THREAD_LIST_FILTER,
    ThreadListFilter,
  );
}

export function useSidebarMode() {
  return useLocalStorage(SIDEBAR_MODE_KEY, DEFAULT_SIDEBAR_MODE, SidebarMode);
}

export function setSidebarMode(mode: SidebarMode): void {
  writeLocalStorageValue(SIDEBAR_MODE_KEY, mode, DEFAULT_SIDEBAR_MODE, SidebarMode);
}

export function useSidebarGroupBy() {
  return useLocalStorage(SIDEBAR_GROUP_BY_KEY, DEFAULT_SIDEBAR_GROUP_BY, SidebarGroupBy);
}

export function setSidebarGroupBy(groupBy: SidebarGroupBy): void {
  writeLocalStorageValue(SIDEBAR_GROUP_BY_KEY, groupBy, DEFAULT_SIDEBAR_GROUP_BY, SidebarGroupBy);
}

/** Per device, as topic keys. */
export function useCollapsedTopicKeys() {
  const [keys, setKeys] = useLocalStorage(
    COLLAPSED_TOPICS_KEY,
    NO_COLLAPSED_TOPIC_KEYS,
    CollapsedTopicKeys,
  );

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
