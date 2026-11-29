import {
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  ProjectId,
  type WorktreeLayoutCommand,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

// The popup sits above the dialog's backdrop only with the app's styles.
import "~/index.css";

const environmentId = EnvironmentId.make("environment:layout");
const projectId = ProjectId.make("project:layout");

type LayoutCommandsInput = {
  readonly projectId: ProjectId;
  readonly approvals?: ReadonlyArray<Pick<WorktreeLayoutCommand, "kind" | "command">>;
};

// SAFETY: empty arrays are valid values of the element types tests push later.
const state = vi.hoisted(() => ({
  commands: [] as WorktreeLayoutCommand[],
  approved: [] as LayoutCommandsInput[],
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const { AsyncResult } = await import("effect/reactivity");

  return {
    ...(await original()),
    // SAFETY: the commands under test are the string stand-ins from the filesystem mock below.
    runAtomCommand: (async (
      _registry: AtomRegistry.AtomRegistry,
      command: string,
      value: { readonly input: LayoutCommandsInput },
    ) => {
      if (command === "approve") state.approved.push(value.input);

      return AsyncResult.success({ commands: state.commands });
    }) as never,
  };
});

// SAFETY: the runAtomCommand fake above dispatches on these command names.
vi.mock(
  import("../state/filesystem"),
  () =>
    ({
      filesystemEnvironment: { readLayoutCommands: "read", approveLayoutCommands: "approve" },
    }) as never,
);

// SAFETY: the approval flow reads only readEnvironmentScope from the session module.
vi.mock(
  import("../state/session"),
  () =>
    ({
      readEnvironmentScope: (_: EnvironmentId, scope: string) =>
        scope === AuthFilesystemReadScope || scope === AuthTerminalOperateScope,
    }) as never,
);

// SAFETY: the registry fake below answers every read with an empty map.
vi.mock(
  import("../state/presentation"),
  () => ({ environmentPresentations: { serverConfigsAtom: "server-configs" } }) as never,
);

// SAFETY: the approval flow only reads server configs, which an empty map satisfies.
vi.mock(
  import("../rpc/atomRegistry"),
  () => ({ appAtomRegistry: { get: () => new Map() } }) as never,
);

import { act, render } from "../../test/render";
import { ensureWorktreeLayoutApproved } from "../worktreeLayoutApproval";
import { WorktreeLayoutApprovalDialogHost } from "./WorktreeLayoutApprovalDialogHost";

const ask = (command: string) => {
  state.commands = [{ kind: "create", command, approved: false }];

  return ensureWorktreeLayoutApproved({ environmentId, projectId, projectTitle: "Shop" });
};

describe("worktree layout approval dialog", () => {
  it("does not approve a request that replaced the one on screen when the press began", async () => {
    state.approved = [];
    await using _screen = await render(<WorktreeLayoutApprovalDialogHost />, { router: false });
    let first: ReturnType<typeof ask> | undefined;
    await act(() => {
      first = ask("./scripts/new-workspace.sh");
    });
    await expect.element(page.getByText("./scripts/new-workspace.sh")).toBeVisible();

    await userEvent.hover(page.getByRole("button", { name: "Approve and continue" }));
    await commands.pointerDown();
    let second: ReturnType<typeof ask> | undefined;

    try {
      await act(() => {
        second = ask("./scripts/other.sh");
      });
      await expect.element(page.getByText("./scripts/other.sh")).toBeVisible();
    } finally {
      // A step that fails here must not leave the button down for the tests that follow.
      await commands.pointerUp();
    }

    await expect(first).resolves.toEqual({ status: "cancelled" });

    // The replacement is still waiting for its own answer.
    await expect.element(page.getByText("./scripts/other.sh")).toBeVisible();
    expect(state.approved).toEqual([]);

    await userEvent.click(page.getByRole("button", { name: "Approve and continue" }));
    await expect(second).resolves.toEqual({ status: "proceed" });
    expect(state.approved).toEqual([
      { projectId, approvals: [{ kind: "create", command: "./scripts/other.sh" }] },
    ]);
  });
});
