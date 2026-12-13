import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  completeConfirmDialogClose,
  isConfirmDialogActive,
  readConfirmDialogState,
  releaseConfirmDialogContainer,
  requestConfirmDialog,
  resetConfirmDialogForTests,
  respondToConfirmDialog,
  subscribeConfirmDialogHost,
} from "./confirmDialog";

const mountHost = () => subscribeConfirmDialogHost(() => {});

// SAFETY: the store only compares containers by identity and reads an optional owner document.
const popOutBody = () => ({}) as HTMLElement;

function requireConfirmation(confirmation: Promise<boolean> | undefined): Promise<boolean> {
  if (!confirmation) {
    throw new Error("Expected a registered confirmation host.");
  }

  return confirmation;
}

describe("confirm dialog coordinator", () => {
  beforeEach(() => {
    resetConfirmDialogForTests();
  });

  it("serializes concurrent confirmations", async () => {
    const unregister = mountHost();

    const first = requireConfirmation(
      requestConfirmDialog("Delete the project?", { initialFocus: "confirm" }),
    );

    const second = requireConfirmation(requestConfirmDialog("Delete the worktree too?"));

    respondToConfirmDialog(false);
    await expect(first).resolves.toBe(false);
    expect(readConfirmDialogState()).toEqual({
      status: "closing",
      message: "Delete the project?",
      variant: "default",
      initialFocus: "confirm",
    });

    completeConfirmDialogClose();
    expect(readConfirmDialogState()).toEqual({
      status: "confirming",
      message: "Delete the worktree too?",
      variant: "default",
    });

    respondToConfirmDialog(true);
    await expect(second).resolves.toBe(true);
    completeConfirmDialogClose();
    expect(readConfirmDialogState()).toEqual({ status: "idle" });
    unregister();
  });

  it("finishes a closing confirmation when its pop-out closes mid-animation", async () => {
    const unregister = mountHost();
    const container = popOutBody();
    const first = requireConfirmation(requestConfirmDialog("Delete the snapshot?", { container }));
    const second = requireConfirmation(requestConfirmDialog("Delete the worktree?"));

    respondToConfirmDialog(true);
    await expect(first).resolves.toBe(true);
    releaseConfirmDialogContainer(container);
    expect(readConfirmDialogState()).toEqual({
      status: "confirming",
      message: "Delete the worktree?",
      variant: "default",
    });

    respondToConfirmDialog(false);
    await expect(second).resolves.toBe(false);
    completeConfirmDialogClose();

    const third = requireConfirmation(requestConfirmDialog("Remove it?", { container }));
    respondToConfirmDialog(true);
    await expect(third).resolves.toBe(true);
    releaseConfirmDialogContainer(container);
    expect(readConfirmDialogState()).toEqual({ status: "idle" });
    expect(isConfirmDialogActive()).toBe(false);
    unregister();
  });
});
