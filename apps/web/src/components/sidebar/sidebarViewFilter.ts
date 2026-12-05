import {
  DEFAULT_THREAD_LIST_FILTER,
  ThreadListFilter,
} from "@t3tools/client-runtime/state/thread-list-filter";

import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";

// Per device, like the sidebar lens.
const SIDEBAR_VIEW_FILTER_KEY = "t3code:sidebar:view-filter";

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
