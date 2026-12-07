import type { ScopedThreadRef } from "@t3tools/contracts";

type SettleAndAdvance = (threadRef: ScopedThreadRef) => void;

let registeredSettleAndAdvance: SettleAndAdvance | null = null;

export function registerSettleAndAdvance(handler: SettleAndAdvance): () => void {
  registeredSettleAndAdvance = handler;

  return () => {
    if (registeredSettleAndAdvance === handler) registeredSettleAndAdvance = null;
  };
}

/** False means no sidebar is mounted; settle in place. */
export function settleAndAdvance(threadRef: ScopedThreadRef): boolean {
  if (!registeredSettleAndAdvance) return false;
  registeredSettleAndAdvance(threadRef);

  return true;
}

const advancingThreadKeys = new Set<string>();

/** Marks that the settle of `key` will move the route on its own; returns the release. */
export function markSettleAdvancing(key: string): () => void {
  advancingThreadKeys.add(key);

  return () => advancingThreadKeys.delete(key);
}

/** Whether a settle in flight for `key` will move the route on its own. */
export function isSettleAdvancing(key: string): boolean {
  return advancingThreadKeys.has(key);
}
