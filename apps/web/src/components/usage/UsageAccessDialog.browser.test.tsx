import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

interface UsageAccessMockState {
  mutateProviderInstance: ReturnType<typeof vi.fn>;
  config: Atom.Atom<object> | null;
}

const state = vi.hoisted((): UsageAccessMockState => ({
  mutateProviderInstance: vi.fn(),
  config: null,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      // SAFETY: the test sets `state.config` to the atom of a server config before it renders, and
      // that atom is what the dialog reads from the real configValueAtom's result.
      configValueAtom: (() => state.config) as never,
      // SAFETY: the dialog only passes this command on to useAtomCommand, which the mock below
      // resolves by this name to the vi.fn that records the mutation.
      mutateProviderInstance: "mutateProviderInstance" as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  // SAFETY: the only command the dialog runs is the mutation named above, and the vi.fn it maps to
  // takes the request and resolves a command result, as the real hook's function does.
  useAtomCommand: ((command: "mutateProviderInstance") => state[command]) as never,
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageAccessQuestion, type UsageAccessPrompt } from "./UsageAccessDialog";

const environmentId = EnvironmentId.make("primary");

const prompt = (driver: string): UsageAccessPrompt => ({
  environmentId,
  environmentLabel: "cups",
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
});

it("says what each agent's access reads and saves only the agents left on", async () => {
  state.config = Atom.make({ settings: { providerInstances: {} } });
  state.mutateProviderInstance.mockReset().mockResolvedValue(AsyncResult.success(undefined));

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageAccessQuestion prompts={[prompt("claudeAgent"), prompt("codex")]} />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Session history and sign-in")).toBeVisible();
  await expect.element(screen.getByText("Session history", { exact: true })).toBeVisible();

  await screen.getByRole("switch", { name: /Codex/ }).click();
  await screen.getByRole("button", { name: "Allow", exact: true }).click();
  await vi.waitFor(() => expect(state.mutateProviderInstance).toHaveBeenCalledTimes(2));

  const saved = state.mutateProviderInstance.mock.calls.map(
    ([call]) => call.input.providerInstanceMutation.instance,
  );

  expect(saved).toEqual([
    { driver: "claudeAgent", usageAccess: "allowed" },
    { driver: "codex", usageAccess: "denied" },
  ]);
});
