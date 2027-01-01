import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({ detail: "", sent: [] as unknown[] }));

vi.mock(import("~/state/use-atom-command"), async () => {
  const { PullRequestOperationError } = await import("@t3tools/contracts/pullRequest");
  const { Cause } = await import("effect");
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomCommand: (() => async (call: { readonly input: unknown }) => {
      state.sent.push(call.input);
      return AsyncResult.failure(
        Cause.fail(new PullRequestOperationError({ operation: "runAction", detail: state.detail })),
      );
    }) as never,
  };
});

import "~/index.css";
import { render } from "../../../test/render";
import { ToastProvider } from "../ui/toast";
import { PullRequestStackMenu } from "./PullRequestStackMenu";

function setup(detail: string) {
  state.detail = detail;
  state.sent = [];
}

const HEAD_MOVED = "The stack head moved. Refresh the stack before trying again.";

it(`Merge stack refused with ${HEAD_MOVED} shows ${HEAD_MOVED}`, async () => {
  setup(HEAD_MOVED);
  await using screen = await render(
    <ToastProvider>
      <PullRequestStackMenu
        environmentId={EnvironmentId.make("environment")}
        reference={{
          projectId: ProjectId.make("project"),
          repository: "owner/repository",
          number: 2,
        }}
        hostLabel="GitHub"
        terminology={sourceControlClients.get("github").changeRequest}
        stack={{
          id: "stack",
          number: 1,
          url: "https://github.com/owner/repository/stack/1",
          base: "main",
          layers: [{ number: 2, headBranch: "feature", headSha: "abc123", state: "open" }],
        }}
        canMerge
        shownHeadSha="shown"
        stale={false}
        canRebase
        canAutoMerge={false}
        preferAutoMerge={false}
        autoMergeArmed={false}
        canCancelAutoMerge={false}
        mergeMethod="squash"
        onActed={() => {}}
      />
    </ToastProvider>,
  );
  await screen.getByRole("button", { name: "Merge stack", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Merge stack", exact: true }).click();
  await expect.element(page.getByText(HEAD_MOVED, { exact: true })).toBeInTheDocument();
  // The stack's own read can be ahead of the head the reader was shown; a merge lands only that one.
  expect(state.sent).toEqual([
    expect.objectContaining({
      expectedHeadSha: "shown",
      expectedStackHeads: [{ number: 2, headSha: "abc123" }],
    }),
  ]);
});
