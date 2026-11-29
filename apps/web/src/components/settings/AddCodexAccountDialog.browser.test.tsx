import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry as registry } from "../../rpc/atomRegistry";

interface SettingsUpdateCall {
  readonly input: {
    readonly patch: {
      readonly providerInstances?: Readonly<Record<string, ProviderInstanceConfig>>;
    };
  };
}

const setup = vi.hoisted(() => ({
  update: vi.fn(async (_call: SettingsUpdateCall) => AsyncResult.success(undefined)),
}));

// SAFETY: the hoisted placeholder widens its initial null; the test assigns the providers atom.
const providersAtom = vi.hoisted(() => ({ current: null as Atom.Atom<unknown> | null }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  // SAFETY: partial test double; `never` lets the stub stand in for the real export's wider type.
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => providersAtom.current) as never,
      updateSettings: setup.update as never,
    },
  };
});

// SAFETY: partial test double; `never` lets the stub stand in for the real export's wider type.
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (<Command,>(command: Command) => command) as never,
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

// SAFETY: partial test double; `never` lets the stub stand in for the real export's wider type.
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({ providerInstances: {} })) as never,
}));

import { AddCodexAccountDialog } from "./AddCodexAccountDialog";

const environmentId = EnvironmentId.make("local");

function codexProvider(
  instanceId: ProviderInstanceId,
  auth: ServerProvider["auth"],
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    installed: true,
    enabled: true,
    version: "test-version",
    status: "ready",
    auth,
    checkedAt: "2026-09-02T00:00:00.000Z",
    models: [],
    skills: [],
    slashCommands: [],
    setup: { canAuthenticate: true, canInstall: false },
  };
}

function createdInstanceId(): ProviderInstanceId {
  const call = setup.update.mock.calls[0];

  if (call === undefined) throw new Error("updateSettings was not called.");

  return ProviderInstanceId.make(Object.keys(call[0].input.patch.providerInstances ?? {})[0]!);
}

function Owner({
  onClose,
  onAccountCreated,
}: {
  readonly onClose: () => void;
  readonly onAccountCreated: (instanceId: ProviderInstanceId) => void;
}) {
  const [shown, setShown] = useState(true);

  return shown ? (
    <AddCodexAccountDialog
      environmentId={environmentId}
      onClose={() => {
        onClose();
        setShown(false);
      }}
      onAccountCreated={onAccountCreated}
      renderSetup={() => <p>Sign in to ChatGPT</p>}
    />
  ) : null;
}

describe("AddCodexAccountDialog", () => {
  it("plays its close animation before the owner unmounts it once the account connects", async () => {
    const atom = Atom.make<ReadonlyArray<ServerProvider> | null>([]).pipe(Atom.keepAlive);
    providersAtom.current = atom;
    const onClose = vi.fn();
    const onAccountCreated = vi.fn();
    // A long exit transition that the test finishes by hand, so the close is
    // observable mid-animation without waiting on real time.
    const style = document.createElement("style");
    style.textContent = `[data-slot="dialog-popup"] { transition: opacity 600s; }
      [data-slot="dialog-popup"][data-ending-style] { opacity: 0; }`;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Owner onClose={onClose} onAccountCreated={onAccountCreated} />
      </AppAtomRegistryProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    const instanceId = createdInstanceId();
    await act(() => registry.set(atom, [codexProvider(instanceId, { status: "unauthenticated" })]));
    // Telling the owner about the account does not skip the dialog's own sign-in.
    await expect.element(page.getByText("Sign in to ChatGPT")).toBeVisible();

    await act(() =>
      registry.set(atom, [
        codexProvider(instanceId, { status: "authenticated", subscriptionSharing: true }),
      ]),
    );
    // Closing the dialog starts its exit animation; unmounting now would cut it off.
    await vi.waitFor(() => expect(document.getAnimations()).not.toHaveLength(0));
    expect(onClose).not.toHaveBeenCalled();

    await act(() => {
      for (const animation of document.getAnimations()) animation.finish();
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    // onClose runs before the owner's unmount commits, so wait for the dialog to leave the DOM.
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});
