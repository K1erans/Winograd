import * as Effect from "effect/Effect";

/** An identity token for one scroller; owners are told apart by reference, not by shape. */
type ListScrollOwner = Record<never, never>;

const DEFAULT_SCROLL_OWNER: ListScrollOwner = {};
const activeScrollers = new Set<ListScrollOwner>();
const idleWaiters = new Set<() => void>();

export function isListScrolling(): boolean {
  return activeScrollers.size > 0;
}

export function setListScrolling(
  scrolling: boolean,
  owner: ListScrollOwner = DEFAULT_SCROLL_OWNER,
): void {
  if (scrolling) {
    activeScrollers.add(owner);

    return;
  }

  if (!activeScrollers.delete(owner) || activeScrollers.size > 0) {
    return;
  }

  if (idleWaiters.size === 0) return;
  const waiters = Array.from(idleWaiters);
  idleWaiters.clear();

  for (const notify of waiters) {
    notify();
  }
}

export const waitUntilScrollIdle: Effect.Effect<void> = Effect.suspend(() => {
  if (!isListScrolling()) return Effect.void;

  return Effect.callback<void>((resume) => {
    const onIdle = () => resume(Effect.void);
    idleWaiters.add(onIdle);

    return Effect.sync(() => {
      idleWaiters.delete(onIdle);
    });
  });
});
