import {
  DEFAULT_THREAD_LIST_FILTER,
  ThreadListFilter,
} from "@t3tools/client-runtime/state/thread-list-filter";
import { Schema } from "effect";

import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";

// Per device, like the sidebar lens.
const SIDEBAR_VIEW_FILTER_KEY = "t3code:sidebar:view-filter";
const SIDEBAR_MODE_KEY = "t3code:sidebar:mode";

/** Chat lists threads without a project; Work lists threads in a project. Not a filter. */
export const SidebarMode = Schema.Literals(["chat", "work"]);

export type SidebarMode = typeof SidebarMode.Type;

const DEFAULT_SIDEBAR_MODE: SidebarMode = "work";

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
