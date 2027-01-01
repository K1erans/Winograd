import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import * as localApi from "../../localApi";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const instanceId = ProviderInstanceId.make("codex");
const authorizationUrl = "https://auth.openai.com/oauth/authorize?state=1";

const atoms: {
  auth: Atom.Atom<AsyncResult.AsyncResult<ProviderAuthState>> | null;
  install: Atom.Atom<AsyncResult.AsyncResult<null>> | null;
} = vi.hoisted(() => ({ auth: null, install: null }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      // SAFETY: the section only reads this family's atom, an AsyncResult of the auth state,
      // through useEnvironmentQuery.
      providerAuthState: (() => atoms.auth) as never,
      // SAFETY: as above, for the install state, which these tests leave empty.
      providerInstallState: (() => atoms.install) as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  // SAFETY: the callback fails before any command runs, so no command result is read here.
  useAtomCommand: (() => async () => ({ _tag: "Success" as const })) as never,
}));

vi.mock(import("../../localApi"), { spy: true });

import { CodexSetupSection } from "./CodexSetupSection";

const environmentId = EnvironmentId.make("local");

const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  installed: true,
  enabled: true,
  version: "test-version",
  status: "ready",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-09-02T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: true, canInstall: false },
};

function setup() {
  const auth: ProviderAuthState = {
    instanceId,
    phase: "waiting",
    flowId: "flow-1",
    authorizationUrl,
    expiresAt: null,
    message: null,
  };

  atoms.auth = Atom.make(AsyncResult.success(auth)).pipe(Atom.keepAlive);
  atoms.install = Atom.make(AsyncResult.success(null)).pipe(Atom.keepAlive);
}

describe("CodexSetupSection desktop sign-in", () => {
  it("listens for the callback again after a failed callback", async () => {
    setup();

    const receiveProviderAuthCallback = vi.fn(async (_url: string): Promise<string> => {
      throw new Error("callback server failed");
    });

    using _bridge = stubGlobal("desktopBridge", {
      receiveProviderAuthCallback,
      cancelProviderAuthCallback: async () => undefined,
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    });

    const openExternal = vi.fn(async (_url: string) => {});

    // SAFETY: the section uses only shell.openExternal from the local API.
    using _localApi = vi.spyOn(localApi, "ensureLocalApi").mockReturnValue({
      shell: { openExternal: (url: string) => openExternal(url) },
    } as ReturnType<typeof localApi.ensureLocalApi>);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <CodexSetupSection
          environmentId={environmentId}
          instanceId={instanceId}
          provider={provider}
          enabled
        />
      </AppAtomRegistryProvider>,
    );

    const open = screen.getByRole("button", { name: "Open sign-in page" });

    await userEvent.click(open);
    await expect
      .element(screen.getByText("Could not finish sign-in on this computer. Try again."))
      .toBeVisible();
    await userEvent.click(open);

    await vi.waitFor(() => expect(receiveProviderAuthCallback).toHaveBeenCalledTimes(2));
    expect(openExternal).not.toHaveBeenCalled();
  });
});
