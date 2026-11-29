import type { ReactNode } from "react";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import type { AssetUrlState } from "../../state/asset-url-state";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  // SAFETY: an empty seed widened to the values tests assign later.
  openedLinks: [] as string[],
  // SAFETY: an empty seed widened to the values tests assign later.
  openWindow: null as ((event: { nativeEvent: { targetUrl: string } }) => void) | null,
  // SAFETY: an empty seed widened to the values tests assign later.
  message: null as ((event: { nativeEvent: { data: string } }) => void) | null,
  injectedJavaScript: "",
  // SAFETY: an empty seed widened to the values tests assign later.
  preview: null as FilePreviewSource | null,
}));

type Children = { children?: ReactNode };

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: Children) => <div>{children}</div>,
  Pressable: ({ children }: Children) => <div>{children}</div>,
}));

vi.mock("react-native-webview", () => ({
  WebView: (props: {
    onOpenWindow: typeof harness.openWindow;
    onMessage: typeof harness.message;
    injectedJavaScript: string;
  }) => {
    harness.openWindow = props.onOpenWindow;
    harness.message = props.onMessage;
    harness.injectedJavaScript = props.injectedJavaScript;

    return null;
  },
}));

vi.mock("../../components/ui/FilePreviewModal", () => ({
  FilePreviewModal: (props: { source: FilePreviewSource }) => {
    harness.preview = props.source;

    return null;
  },
}));

vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));

vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
}));

vi.mock("../../lib/htmlRenderTheme", () => ({
  mobileHtmlRenderTheme: () => ({ variables: {} }),
}));

vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({}),
}));

vi.mock("../../state/assets", async () => {
  const { Data } = await import("effect");
  const AssetUrlState = Data.taggedEnum<AssetUrlState>();

  return {
    useAssetUrlState: () => AssetUrlState.Loading(),
    useRefreshAssetUrl: () => async () => null,
  };
});

vi.mock("../../native/useOpenPullRequest", () => ({
  useOpenPullRequest: () => async (url: string) => {
    harness.openedLinks.push(url);

    return true;
  },
}));

vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));

import { HtmlRenderWebView } from "./HtmlRenderWebView";

it("opens a render's issue link the way the thread's own links open", async () => {
  // SAFETY: React reads this flag from the global scope; the test environment does not declare it.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(<HtmlRenderWebView uri="https://assets.test/render.html" title="Links" nested />),
  );

  const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
  await act(async () => harness.openWindow?.({ nativeEvent: { targetUrl: issueUrl } }));

  expect(harness.openedLinks).toEqual([issueUrl]);
  await act(async () => root.unmount());
});

it("opens a tapped render image in the image viewer with the page's other images", async () => {
  // SAFETY: React reads this flag from the global scope; the test environment does not declare it.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <HtmlRenderWebView uri="https://assets.test/render.html" title="Gallery" nested={false} />,
    ),
  );

  expect(harness.injectedJavaScript).toContain("t3/notifications/open-image");

  const images = [
    { src: "data:image/png;base64,AAAA", name: "settings.png" },
    { src: "https://assets.test/profile.png", name: "profile.png" },
  ];

  await act(async () =>
    harness.message?.({
      nativeEvent: {
        data: JSON.stringify({
          jsonrpc: "2.0",
          method: "t3/notifications/open-image",
          params: { src: images[1]!.src, name: images[1]!.name, images, index: 1 },
        }),
      },
    }),
  );

  const gallery = images.map((image) => ({ kind: "image", uri: image.src, name: image.name }));
  expect(harness.preview).toEqual({ ...gallery[1], gallery });
  await act(async () => root.unmount());
});
