import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts/ipc";
import type { ReactNode } from "react";

import { useThreadPopoutStore } from "./threadPopoutStore";

type ConfirmDialogRequestOptions = ConfirmDialogOptions & {
  /** Scrolls between the question and the buttons. */
  readonly details?: ReactNode;
  readonly container?: HTMLElement | undefined;
};

type Confirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  /** Another window's body when the request comes from UI shown there. */
  readonly container: HTMLElement | undefined;
  readonly details: ReactNode;
};

type ConfirmDialogState =
  | { readonly status: "idle" }
  | (Confirmation & { readonly status: "confirming" | "closing" });

const idleState: ConfirmDialogState = { status: "idle" };

function windowDocument(container: HTMLElement | undefined): Document | undefined {
  return container?.ownerDocument ?? globalThis.document;
}

/** A confirmation queued behind one in another window would otherwise wait unseen. */
function focusOtherWindow(shownIn: HTMLElement | undefined, requestedIn: HTMLElement | undefined) {
  const shownDocument = windowDocument(shownIn);
  if (shownDocument !== windowDocument(requestedIn)) shownDocument?.defaultView?.focus();
}

function createConfirmDialogQueue() {
  let state: ConfirmDialogState = idleState;
  const pending: Array<Confirmation & { resolve: (confirmed: boolean) => void }> = [];
  const listeners = new Set<() => void>();

  function publish(next: ConfirmDialogState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function showNext() {
    const next = pending[0];
    if (!next) return publish(idleState);
    const { message, variant, initialFocus, container, details } = next;
    publish({ status: "confirming", message, variant, initialFocus, container, details });
  }

  function reset() {
    listeners.clear();
    for (const confirmation of pending.splice(0)) confirmation.resolve(false);
    state = idleState;
  }

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) reset();
      };
    },
    request(message: string, options?: ConfirmDialogRequestOptions) {
      if (listeners.size === 0) return undefined;
      return new Promise<boolean>((resolve) => {
        pending.push({
          message,
          variant: options?.variant ?? "default",
          initialFocus: options?.initialFocus,
          container: options?.container,
          details: options?.details,
          resolve,
        });
        if (state.status === "idle") showNext();
        else if (state.status === "confirming") {
          focusOtherWindow(state.container, options?.container);
        }
      });
    },
    // A late click or animation callback must never answer the next question.
    respond(shown: ConfirmDialogState, confirmed: boolean) {
      if (state !== shown || state.status !== "confirming") return;
      pending.shift()?.resolve(confirmed);
      publish({ ...state, status: "closing" });
    },
    completeClose(shown: ConfirmDialogState) {
      if (state === shown && state.status === "closing") showNext();
    },
    /**
     * Shows confirmations aimed at a closing window in this window instead. A
     * dialog already closing there is finished: its exit animation never ends in
     * a dead document.
     */
    release(container: HTMLElement) {
      for (const [index, item] of pending.entries()) {
        if (item.container === container) pending[index] = { ...item, container: undefined };
      }
      if (state.status === "idle" || state.container !== container) return;
      if (state.status === "closing") showNext();
      else publish({ ...state, container: undefined });
    },
    reset,
  };
}

const mainQueue = createConfirmDialogQueue();
const popoutQueues = new WeakMap<Window, typeof mainQueue>();

/** Each window mounts its own host. Unmounting cancels its active and queued questions. */
export function confirmDialogsFor(view: Window) {
  if (view === globalThis.window) return mainQueue;
  let queue = popoutQueues.get(view);
  if (!queue) {
    queue = createConfirmDialogQueue();
    popoutQueues.set(view, queue);
  }
  return queue;
}

function workingWindow() {
  const { popouts, workingKey } = useThreadPopoutStore.getState();
  return popouts.find((popout) => popout.key === workingKey)?.window ?? globalThis.window;
}

/**
 * Undefined means no themed host is available. A `container` request is shown by the main
 * window's host, portaled into that container's window.
 */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogRequestOptions,
  view = options?.container ? globalThis.window : workingWindow(),
): Promise<boolean> | undefined {
  if (view?.closed) return undefined;
  return confirmDialogsFor(view).request(message, options);
}

export function isConfirmDialogActive(): boolean {
  return confirmDialogsFor(workingWindow()).read().status !== "idle";
}

/** Moves confirmations shown in a closing pop-out back to the main window. */
export function releaseConfirmDialogContainer(container: HTMLElement): void {
  mainQueue.release(container);
}

export const resetConfirmDialogForTests = mainQueue.reset;
