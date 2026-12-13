import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts";

type Confirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  /** Another window's body when the request comes from UI shown there. */
  readonly container: HTMLElement | undefined;
};

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | ({ readonly status: "confirming" | "closing" } & Confirmation);

type PendingConfirmation = Confirmation & { readonly resolve: (confirmed: boolean) => void };

const idleState: ConfirmDialogState = { status: "idle" };

function shown({ message, variant, initialFocus, container }: Confirmation): Confirmation {
  return { message, variant, initialFocus, container };
}

let state: ConfirmDialogState = idleState;
let activeConfirmation: PendingConfirmation | null = null;
let queuedConfirmations: PendingConfirmation[] = [];
const listeners = new Set<() => void>();

function publish(next: ConfirmDialogState): void {
  state = next;

  for (const listener of listeners) {
    listener();
  }
}

function resolvePendingConfirmations(confirmed: boolean): void {
  activeConfirmation?.resolve(confirmed);

  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(confirmed);
  }

  activeConfirmation = null;
  queuedConfirmations = [];
}

function windowDocument(container: HTMLElement | undefined): Document | undefined {
  return container?.ownerDocument ?? globalThis.document;
}

/** A confirmation queued behind one in another window would otherwise wait unseen. */
function focusOtherWindow(shownIn: HTMLElement | undefined, requestedIn: HTMLElement | undefined) {
  const shownDocument = windowDocument(shownIn);

  if (shownDocument !== windowDocument(requestedIn)) shownDocument?.defaultView?.focus();
}

export function readConfirmDialogState(): ConfirmDialogState {
  return state;
}

/**
 * Only themed hosts subscribe, so a subscriber is a mounted host. When the last
 * one leaves, pending confirmations resolve as cancelled.
 */
export function subscribeConfirmDialogHost(listener: () => void): () => void {
  listeners.add(listener);

  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    resolvePendingConfirmations(false);
    publish(idleState);
  };
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogOptions & { readonly container?: HTMLElement | undefined },
): Promise<boolean> | undefined {
  if (listeners.size === 0) return undefined;

  const confirmation = new Promise<boolean>((resolve) => {
    const pending = {
      message,
      variant: options?.variant ?? "default",
      initialFocus: options?.initialFocus,
      container: options?.container,
      resolve,
    } satisfies PendingConfirmation;

    if (activeConfirmation || state.status === "closing") {
      queuedConfirmations.push(pending);

      if (state.status === "confirming") focusOtherWindow(state.container, pending.container);

      return;
    }

    activeConfirmation = pending;
    publish({ ...shown(pending), status: "confirming" });
  });

  return confirmation;
}

export function isConfirmDialogActive(): boolean {
  return state.status !== "idle" || activeConfirmation !== null || queuedConfirmations.length > 0;
}

export function respondToConfirmDialog(confirmed: boolean): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  confirmation.resolve(confirmed);
  publish({ ...state, status: "closing" });
}

export function completeConfirmDialogClose(): void {
  if (state.status !== "closing") return;

  const next = queuedConfirmations.shift();

  if (!next) {
    publish(idleState);

    return;
  }

  activeConfirmation = next;
  publish({ ...shown(next), status: "confirming" });
}

/**
 * Shows confirmations aimed at a closing window in the main window instead. A
 * dialog already closing there is finished: its exit animation never ends in a
 * dead document.
 */
export function releaseConfirmDialogContainer(container: HTMLElement): void {
  const release = <C extends Confirmation>(item: C): C =>
    item.container === container ? { ...item, container: undefined } : item;

  activeConfirmation = activeConfirmation && release(activeConfirmation);
  queuedConfirmations = queuedConfirmations.map(release);

  if (state.status === "idle" || state.container !== container) return;

  if (state.status === "closing") completeConfirmDialogClose();
  else publish(release(state));
}

export function resetConfirmDialogForTests(): void {
  listeners.clear();
  resolvePendingConfirmations(false);
  publish(idleState);
}
