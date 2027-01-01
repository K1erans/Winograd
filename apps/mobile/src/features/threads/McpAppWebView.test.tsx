import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

type Children = { children?: ReactNode };

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: Children) => <div>{children}</div>,
}));

vi.mock("react-native-webview", () => ({
  WebView: (props: { onError: () => void }) => <button data-webview onClick={props.onError} />,
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ addListener: () => () => {} }),
}));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.0.0" } } }));

vi.mock("@t3tools/client-runtime/mcp-apps", () => ({
  makeMcpAppHost: () => ({}),
  McpAppHostRefusal: class extends Error {},
  mcpAppStyleVariables: () => ({}),
  mcpResourceBytes: () => undefined,
}));

vi.mock("@t3tools/client-runtime/environment", () => ({ scopeThreadRef: () => ({}) }));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  squashAtomCommandFailure: () => undefined,
}));

vi.mock("../../components/ui/Button", () => ({ Button: () => null }));

vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));

vi.mock("../../components/ui/Dialog", () => ({ alert: () => {} }));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: Children) => <span>{children}</span>,
}));

vi.mock("../../i18n/messages", () => ({ m: (text: string) => text }));

vi.mock("../../lib/attachmentDownload", () => ({ shareGeneratedAttachment: async () => false }));

vi.mock("../../lib/htmlRenderTheme", () => ({
  mobileHtmlRenderTheme: () => ({ appearance: "light", variables: {} }),
}));

vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: async () => false }));

vi.mock("../../lib/uuid", () => ({ uuidv4: () => "secret" }));

vi.mock("../../lib/webViewDecelerationRate", () => ({ webViewDecelerationRate: "normal" }));

vi.mock("../../state/assets", () => ({
  useAssetUrlState: (_environmentId: string, resource: { attachmentId: string }) => ({
    _tag: "Success",
    url: `https://assets.test/${resource.attachmentId}.html`,
    mcpAppDocumentProof: "proof",
  }),
}));

vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { subscribe: () => () => {} } }));

vi.mock("../../state/entities", () => ({
  useEnvironmentPreviewTunnelOff: () => false,
  useThreadShell: () => null,
}));

vi.mock("../../state/mcpApps", () => ({
  mcpAppEnvironment: { toolInfoQuery: () => ({}) },
}));

vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { turnItem: () => ({}) },
}));

vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));

vi.mock("../../state/thread-outbox", () => ({ enqueueThreadOutboxMessage: async () => {} }));

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => ({}) }));

vi.mock("../browser/useOpenLocalPreview", () => ({ useOpenLocalPreview: () => () => {} }));

vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({}),
}));

vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => () => {} }));

import { ThreadMcpApp } from "./McpAppWebView";

const appProps = (attachmentId: string, server: string) => ({
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  conversationThreadId: ThreadId.make("thread"),
  itemId: TurnItemId.make("item"),
  revision: "1",
  width: 320,
  app: { attachmentId, server, tool: "show", resourceUri: `ui://${server}/app` },
});

it("shows the next app after the previous app crashed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => root.render(<ThreadMcpApp {...appProps("a", "maps")} />));
    await act(async () => container.querySelector<HTMLElement>("[data-webview]")!.click());
    expect(container.textContent).toContain("Unable to load the maps app");

    await act(async () => root.render(<ThreadMcpApp {...appProps("b", "charts")} />));
    expect(container.textContent).not.toContain("Unable to load");
    expect(container.querySelector("[data-webview]")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
