import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    // SAFETY: only widens null to the nullable error string the tests assign.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    cameraGranted: false,
    // SAFETY: only widens undefined to the optional handler type the camera mock assigns.
    onBarcodeScanned: undefined as ((result: { readonly data: string }) => void) | undefined,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Pressable: Children,
  Linking: { openSettings: vi.fn() },
  StyleSheet: { absoluteFill: {} },
}));

vi.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));

vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));

vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => true,
  useNavigation: () => ({ canGoBack: () => true, goBack: vi.fn(), dispatch: vi.fn() }),
  useRoute: () => ({ name: "ConnectionsNew" }),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));

vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));

vi.mock("expo-camera", () => ({
  CameraView: (props: { onBarcodeScanned: (result: { readonly data: string }) => void }) => {
    harness.onBarcodeScanned = props.onBarcodeScanned;

    return null;
  },
  useCameraPermissions: () => [harness.cameraGranted ? { granted: true } : null, vi.fn()],
}));

vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(async () => {}),
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));

vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));

vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));

vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
    onSubmitEditing,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
    onSubmitEditing?: () => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") onSubmitEditing?.();
      }}
    />
  ),
}));

vi.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));

vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));

vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));

vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));

vi.mock("../settings/components/SettingsScreen", () => ({ SettingsScreen: Children }));

vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: vi.fn(),
  openSettings: vi.fn(),
}));

vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));

vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));

vi.mock("./CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));

vi.mock("./environmentSections", () => ({
  splitEnvironmentSections: () => ({ connectedCloudEnvironments: [] }),
}));

vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));

vi.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: vi.fn(),
    onConnectPress: harness.connectPress,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import * as Dialog from "../../components/ui/Dialog";
import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

it("does not show another feature's error as a pairing failure", () => {
  // SAFETY: React reads this optional flag from the global object in test environments.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = "Could not send the message.";
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));

  expect(container.textContent).not.toContain("Could not send the message.");
  expect(container.textContent).toContain("For machines on your local network or tailnet.");

  act(() => root.unmount());
  // Leaving the form must not wipe an error that belongs to another screen.
  expect(harness.pendingConnectionError).toBe("Could not send the message.");
});

it("splits a pasted pairing link and preserves the code during address edits", () => {
  // SAFETY: React reads this optional flag from the global object in test environments.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;

    const enter = (input: HTMLInputElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    enter(code, "manual-code");
    enter(address, "  http://100.82.53.91:3773/pair#token=test-pairing-code\n");
    expect(address.value).toBe("http://100.82.53.91:3773");
    expect(code.value).toBe("test-pairing-code");

    enter(code, "replacement-code");

    for (const value of ["", "100.82.53.92:3773", "http://100.82.53.92:3773/"]) {
      enter(address, value);
      expect(address.value).toBe(value);
      expect(code.value).toBe("replacement-code");
    }
  } finally {
    act(() => root.unmount());
  }
});

it("shows one alert for a burst of unreadable QR frames", () => {
  // SAFETY: React reads this optional global flag, which globalThis's type does not declare.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  harness.cameraGranted = true;
  vi.mocked(Dialog.alert).mockClear();
  const root = createRoot(document.createElement("div"));

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    act(() => {
      harness.onBarcodeScanned!({ data: "   " });
      harness.onBarcodeScanned!({ data: "   " });
    });

    expect(Dialog.alert).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    harness.cameraGranted = false;
  }
});

it("connects once when submit fires twice before the next render", async () => {
  // SAFETY: React reads this optional global flag, which globalThis's type does not declare.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  let finishConnect: ((outcome: { ok: boolean; error: string | null }) => void) | undefined;
  harness.connectPress.mockReset();
  harness.connectPress.mockImplementation(
    () =>
      new Promise((resolve) => {
        finishConnect = resolve;
      }),
  );
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        address,
        "http://100.82.53.91:3773/pair#token=code",
      );
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      code.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      code.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(harness.connectPress).toHaveBeenCalledOnce();
    await act(async () => finishConnect!({ ok: false, error: "Pairing failed." }));
  } finally {
    act(() => root.unmount());
  }
});
