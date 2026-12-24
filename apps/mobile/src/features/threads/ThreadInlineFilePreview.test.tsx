import { createContext, type ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  appState: { currentState: "active" },
  play: () => {},
  releaseAudioSession: (_token: string) => Promise.resolve(),
  retainRow: (_retained: boolean) => {},
}));

vi.mock("react-native", () => ({
  AppState: Object.assign(harness.appState, {
    addEventListener: () => ({ remove: () => {} }),
  }),
  Pressable: (props: {
    accessibilityLabel?: string;
    onPress?: () => void;
    children?: ReactNode;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));

vi.mock("@t3tools/client-runtime/state/attachments", () => ({
  formatAttachmentSize: () => "",
}));

vi.mock("expo-audio", () => ({
  useAudioPlayerStatus: () => ({
    isLoaded: false,
    playing: false,
    isBuffering: false,
    didJustFinish: false,
    currentTime: 0,
    duration: 0,
  }),
}));

vi.mock("../voice-input/usePlaybackAudioPlayer", () => {
  const player = { replace: () => {}, seekTo: async () => {}, play: () => harness.play() };

  return { usePlaybackAudioPlayer: () => player };
});

vi.mock("../../lib/audioSession", () => ({
  acquireAudioSession: () => "token",
  activateAudioSession: async () => {},
  isAudioSessionOwner: () => true,
  pauseAudioPlayer: () => {},
  releaseAudioSession: (token: string) => harness.releaseAudioSession(token),
}));

vi.mock("../../lib/videoAudioSession", () => ({
  useFullscreenVideoOpen: () => false,
  useMediaAudioSessionHold: () => {},
}));

vi.mock("../../lib/localAttachmentPreview", async () => {
  const { Atom } = await import("effect/reactivity");
  const none = Atom.make(null);

  return { localAttachmentPreviewAtom: () => none };
});

vi.mock("../../state/assets", () => ({ useRefreshAssetUrlSuccess: () => async () => null }));

vi.mock("./ThreadMarkdownVideo", () => ({
  ThreadMediaVisibleContext: createContext(true),
  ThreadMediaRetainContext: createContext((retained: boolean) => harness.retainRow(retained)),
}));

vi.mock("../../components/PierreEntryIcon", () => ({ PierreEntryIcon: () => null }));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string }) => <i data-symbol={props.name} />,
}));

import { ThreadInlineFilePreview } from "./ThreadInlineFilePreview";

it("cancels a play request made while the app is already inactive", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using play = vi.spyOn(harness, "play");
  using release = vi.spyOn(harness, "releaseAudioSession");
  using retain = vi.spyOn(harness, "retainRow");
  harness.appState.currentState = "inactive";
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <ThreadInlineFilePreview
          source={{ kind: "document", name: "memo.m4a", uri: "https://assets.test/memo.m4a" }}
          onOpen={() => {}}
        />,
      ),
    );

    await act(async () =>
      container.querySelector<HTMLElement>("[aria-label='Play audio']")!.click(),
    );

    expect(play).not.toHaveBeenCalled();
    expect(container.querySelector("[aria-label='Pause audio']")).toBeNull();
    expect(
      container.querySelector("[aria-label='Play audio'] [data-symbol='play']"),
    ).not.toBeNull();
    expect(release).toHaveBeenCalledWith("token");
    expect(retain).toHaveBeenLastCalledWith(false);
  } finally {
    harness.appState.currentState = "active";
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
