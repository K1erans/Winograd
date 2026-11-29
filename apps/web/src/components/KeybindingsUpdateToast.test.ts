import type { ServerConfigStreamEvent } from "@t3tools/contracts";
import { describe, expect, it, type Mock, vi } from "vite-plus/test";

type ServerEventState = { readonly latestEvent: ServerConfigStreamEvent | null };

type ToastInput = { readonly title?: string };

type ToastMocks = {
  state: import("effect/reactivity").Atom.Writable<ServerEventState> | null;
  readonly addToast: Mock<(toast: ToastInput) => void>;
};

const mocks = vi.hoisted(() => {
  const holder: ToastMocks = { state: null, addToast: vi.fn<(toast: ToastInput) => void>() };

  return holder;
});

function serverEventState() {
  if (mocks.state === null) throw new Error("The ../state/server mock has not been loaded.");

  return mocks.state;
}

// The event atom is derived from server state, as in production; nothing else reads it.
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const state = Atom.make<ServerEventState>({ latestEvent: null });
  mocks.state = state;

  // SAFETY: the toast subscriber reads only these two atoms from the server module.
  return {
    primaryServerConfigAtom: Atom.make(null),
    primaryServerConfigEventAtom: Atom.make((get) => get(state).latestEvent),
  } as never;
});

vi.mock(import("../state/primaryEnvironment"), async () => {
  const { Atom } = await import("effect/reactivity");

  // SAFETY: a null primary environment is a valid value of this atom.
  return { primaryEnvironmentIdAtom: Atom.make(null) } as never;
});

// SAFETY: the warning component renders nothing in this test.
vi.mock(
  import("./KeybindingsConfigWarning"),
  () => ({ KeybindingsConfigWarning: () => null }) as never,
);

// SAFETY: the subscriber uses only toastManager.add and stackedThreadToast.
vi.mock(
  import("./ui/toast"),
  () =>
    ({
      toastManager: { add: mocks.addToast },
      stackedThreadToast: (toast: ToastInput) => toast,
    }) as never,
);

import { appAtomRegistry } from "../rpc/atomRegistry";
import { startKeybindingsUpdateToasts } from "./KeybindingsUpdateToast";

function keybindingsUpdated(
  issues: ReadonlyArray<{ readonly kind: string; readonly message: string }>,
): ServerConfigStreamEvent {
  // SAFETY: the toast subscriber reads only `type` and each issue's `kind` and `message`.
  return { type: "keybindingsUpdated", payload: { keybindings: [], issues } } as never;
}

describe("startKeybindingsUpdateToasts", () => {
  it("only toasts invalid reloads the server reports after start", () => {
    const stop = startKeybindingsUpdateToasts();

    try {
      appAtomRegistry.set(serverEventState(), { latestEvent: keybindingsUpdated([]) });
      appAtomRegistry.set(serverEventState(), {
        latestEvent: keybindingsUpdated([
          { kind: "keybindings.malformed-config", message: "Unexpected token" },
        ]),
      });

      expect(mocks.addToast.mock.calls.map(([toast]) => toast.title)).toEqual([
        "Invalid keybindings configuration",
      ]);
    } finally {
      stop();
    }
  });
});
