import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "./hooks/useLocalStorage";

const THREAD_TABS_STORAGE_KEY = "t3code:thread-tabs:v1";
const ThreadTabKeys = Schema.Array(Schema.String);
const NO_TABS: readonly string[] = [];

/** Scoped thread keys of the open tabs on this device, in tab order. */
export function useThreadTabKeys() {
  return useLocalStorage(THREAD_TABS_STORAGE_KEY, NO_TABS, ThreadTabKeys);
}

/** Opening a thread gives it a tab at the end, or keeps the tab it already has. */
export function recordOpenedThreadTab(key: string): void {
  if (readLocalStorageValue(THREAD_TABS_STORAGE_KEY, NO_TABS, ThreadTabKeys).includes(key)) return;
  writeLocalStorageValue(THREAD_TABS_STORAGE_KEY, (keys) => [...keys, key], NO_TABS, ThreadTabKeys);
}

/** The tab to show after closing `key`: its right neighbour, else its left one. */
export function threadTabAfterClose(keys: readonly string[], key: string): string | null {
  const index = keys.indexOf(key);

  if (index === -1) return null;

  return keys[index + 1] ?? keys[index - 1] ?? null;
}
