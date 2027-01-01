import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useSyncExternalStore } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import type { CloudLinkDesiredState } from "@t3tools/client-runtime/cloud-link";
import type { useUpdatePrimarySettings } from "../../hooks/useSettings";

const environmentId = EnvironmentId.make("primary");

interface Session {
  readonly auth: {
    readonly isLoaded: boolean;
    readonly isSignedIn: boolean;
    readonly userId: string | null;
  };
  readonly linkState: {
    readonly target: object | null;
    readonly data: object | null;
    readonly error: string | null;
  };
}

type UpdateSettings = ReturnType<typeof useUpdatePrimarySettings>;

interface TestState {
  session: Session;
  saved: (() => void) | null;
  reconcile: (desired: CloudLinkDesiredState) => Promise<boolean>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly read: () => Session;
  readonly update: (change: (session: Session) => Session) => void;
}

// Clerk and the link controller are external stores, so the dialog re-reads them on change.
const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();

  // `setup` replaces the session and reconcile before each test.
  const state: TestState = {
    session: {
      auth: { isLoaded: true, isSignedIn: false, userId: null },
      linkState: { target: null, data: null, error: null },
    },
    saved: null,
    reconcile: async () => false,
    subscribe: (listener: () => void) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    read: () => state.session,
    update: (change: (session: Session) => Session) => {
      state.session = change(state.session);

      for (const listener of listeners) listener();
    },
  };

  return state;
});

vi.mock(import("@clerk/react"), async (original) => ({
  ...(await original()),
  // SAFETY: the dialog reads only isLoaded, isSignedIn and userId from useAuth.
  useAuth: (() => useSyncExternalStore(state.subscribe, state.read).auth) as never,
}));

vi.mock(import("../../cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => true,
}));

vi.mock(import("../../cloud/useCloudLinkController"), async (original) => ({
  ...(await original()),
  // SAFETY: the dialog reads only these four fields from its link controller.
  useCloudLinkController: (() => ({
    linkState: useSyncExternalStore(state.subscribe, state.read).linkState,
    operationError: null,
    tunnelLimit: null,
    reconcileCloudState: state.reconcile,
  })) as never,
}));

vi.mock(import("../clerk/T3ConnectAccountPages"), async (original) => ({
  ...(await original()),
  useT3ConnectAccountPage: () => ({ open: null, portals: null }),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  // SAFETY: the dialog reads only environments and isReady.
  useEnvironments: (() => ({ environments: [], isReady: true })) as never,
  usePrimaryEnvironmentId: () => environmentId,
  // SAFETY: the dialog reads only the environment id and its device approval setting.
  usePrimaryEnvironment: (() => ({
    environmentId,
    serverConfig: { settings: { requireConnectDeviceApproval: false } },
  })) as never,
}));

vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  const session = Atom.make(AsyncResult.success({}));

  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      // SAFETY: the dialog reads only whether this AsyncResult has left its Initial state.
      sessionStateAtom: (() => session) as never,
    },
    useEnvironmentScope: () => true,
    readEnvironmentScope: () => true,
    useEnvironmentCanConfigureRelay: () => true,
    readEnvironmentCanConfigureRelay: () => true,
  };
});

vi.mock(import("../../state/managedPolicy"), async (original) => ({
  ...(await original()),
  usePrimaryManagedPolicy: () => undefined,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useUpdatePrimarySettings:
    () => (_patch: Parameters<UpdateSettings>[0], options: Parameters<UpdateSettings>[1]) => {
      state.saved = options?.onSaved ?? null;
    },
}));

vi.mock(import("../../hostedPairing"), async (original) => ({
  ...(await original()),
  isHostedStaticApp: () => false,
}));

vi.mock(import("./CloudEnvironmentConnectList"), async (original) => ({
  ...(await original()),
  CloudEnvironmentConnectRows: () => null,
}));

import { ConnectOnboardingDialog } from "./ConnectOnboardingDialog";

function setup() {
  localStorage.clear();
  state.session = {
    auth: { isLoaded: true, isSignedIn: false, userId: null },
    linkState: { target: {}, data: {}, error: null },
  };
  state.saved = null;
  const reconcile = vi.fn(async (_desired: CloudLinkDesiredState) => true);
  state.reconcile = reconcile;

  return reconcile;
}

describe("ConnectOnboardingDialog", () => {
  it.each([
    [
      "the account signs out",
      (session: Session): Session => ({
        ...session,
        auth: { isLoaded: true, isSignedIn: false, userId: null },
      }),
    ],
    [
      "another account signs in",
      (session: Session): Session => ({
        ...session,
        auth: { isLoaded: true, isSignedIn: true, userId: "user-b" },
      }),
    ],
    [
      "the link state fails",
      (session: Session): Session => ({
        ...session,
        linkState: { ...session.linkState, error: "Relay unavailable" },
      }),
    ],
  ])("does not publish when %s while device approval saves", async (_case, change) => {
    const reconcile = setup();
    await using _screen = await render(<ConnectOnboardingDialog />);
    await act(() =>
      state.update((session) => ({
        ...session,
        auth: { isLoaded: true, isSignedIn: true, userId: "user-a" },
      })),
    );

    await userEvent.click(page.getByRole("switch", { name: "Require approval for new devices" }));
    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    await expect.element(page.getByRole("button", { name: "Enabling…" })).toBeVisible();
    await act(() => state.update(change));
    await act(() => state.saved!());

    expect(reconcile).not.toHaveBeenCalled();
  });
});
