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

/** Stored keys after settled threads' tabs close. The shown thread keeps its tab unless it settled while shown. */
export function threadTabsAfterSettle(
  keys: readonly string[],
  input: {
    readonly isSettled: (key: string) => boolean;
    readonly shownKey: string | null;
    readonly shownJustSettled: boolean;
  },
): readonly string[] {
  const closes = (key: string) =>
    input.isSettled(key) && (key !== input.shownKey || input.shownJustSettled);

  return keys.some(closes) ? keys.filter((key) => !closes(key)) : keys;
}

/** Inserts `key` at `index` (clamped to the end), or returns `keys` unchanged if already present. */
export function threadTabsWithRestored(
  keys: readonly string[],
  key: string,
  index: number,
): readonly string[] {
  if (keys.includes(key)) return keys;

  return keys.toSpliced(index, 0, key);
}

const settledTabIndexes = new Map<string, number>();

/** Remember where a tab closed by settling sat, for Undo. */
export function rememberSettledThreadTab(key: string, index: number): void {
  settledTabIndexes.set(key, index);
}

/** A new settle starts fresh, so its Undo never reopens a tab from an older settle. */
export function forgetSettledThreadTab(key: string): void {
  settledTabIndexes.delete(key);
}

/** Undo of a settle: give the thread back the tab settling closed, at its old index. */
export function restoreSettledThreadTab(key: string): void {
  const index = settledTabIndexes.get(key);

  if (index === undefined) return;
  settledTabIndexes.delete(key);
  writeLocalStorageValue(
    THREAD_TABS_STORAGE_KEY,
    (keys) => threadTabsWithRestored(keys, key, index),
    NO_TABS,
    ThreadTabKeys,
  );
}
