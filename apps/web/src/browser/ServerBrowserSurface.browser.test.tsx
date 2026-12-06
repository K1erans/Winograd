import { EnvironmentId } from "@t3tools/contracts";
import type {
  createPreviewStreamClient,
  PreviewStreamControl,
  PreviewStreamInput,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";

interface SurfaceMocks {
  createClient: ReturnType<typeof vi.fn<typeof createPreviewStreamClient>>;
  sent: PreviewStreamInput[];
  access: { url: string; token: string };
  painted: (() => void) | null;
}

const mocks = vi.hoisted((): SurfaceMocks => ({
  createClient: vi.fn<typeof createPreviewStreamClient>(),
  sent: [],
  access: { url: "ws://preview.test", token: "test" },
  painted: null,
}));

vi.mock(import("@t3tools/client-runtime/preview/server-browser-stream"), async (original) => ({
  ...(await original()),
  createPreviewStreamClient: mocks.createClient,
  createPreviewFramePainter: (_canvas, onPainted) => {
    mocks.painted = onPainted ?? null;

    return { paint: () => undefined, stop: () => undefined };
  },
}));

vi.mock(import("~/state/previewStream"), async (original) => ({
  ...(await original()),
  // SAFETY: the mocked stream client ignores the access; the surface only checks it is present.
  usePreviewStreamAccess: () => mocks.access as never,
}));

import { ServerBrowserSurface } from "./ServerBrowserSurface";

function setup() {
  mocks.sent.length = 0;
  mocks.painted = null;
  mocks.createClient.mockReset().mockImplementation(() => ({
    send: (input: PreviewStreamInput) => {
      mocks.sent.push(input);

      return true;
    },
    stop: () => undefined,
  }));
}

async function renderSurface(controller: PreviewStreamControl["controller"]) {
  const container = document.createElement("div");
  container.style.cssText = "width: 400px; height: 300px; display: flex;";
  await using stack = new AsyncDisposableStack();

  const screen = stack.use(
    await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-copy")}
        threadId="thread-copy"
        tabId="tab-copy"
        visible
        followSize={false}
        className="flex-1"
      />,
      { container },
    ),
  );

  await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  await act(() =>
    handlers.onControl?.({ canOperate: true, controller, generation: 1, dialog: null }),
  );
  mocks.sent.length = 0;
  const input = container.querySelector("textarea")!;
  const canvas = container.querySelector("canvas")!;
  stack.move();

  return { screen, input, canvas };
}

const keys = () => mocks.sent.filter((input) => input.type === "key");

describe("ServerBrowserSurface clipboard commands", () => {
  it("sends a keyboard Copy or Cut once and leaves menu Copy working after any shortcut", async () => {
    setup();
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    await userEvent.click(canvas);
    input.focus();
    const prevented: boolean[] = [];

    const onKeyDown = (event: KeyboardEvent) => {
      if (/^[cx]$/i.test(event.key)) prevented.push(event.defaultPrevented);
    };

    window.addEventListener("keydown", onKeyDown);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };

    // An unprevented copy or cut key also makes the browser fire copy or cut: here Chromium's
    // Ctrl key binding, on macOS Electron's menu after the Meta keyup.
    for (const [shortcut, cancels] of [
      ["{Control>}x{/Control}", true],
      ["{Control>}c{/Control}", true],
      ["{Meta>}{x>}{/Meta}{/x}", true],
      ["{Control>}{Shift>}c{/Shift}{/Control}", false],
      ["{Control>}{Alt>}x{/Alt}{/Control}", false],
    ] as const) {
      mocks.sent.length = 0;
      prevented.length = 0;
      await userEvent.keyboard(shortcut);
      expect(prevented, shortcut).toEqual([cancels]);
      expect(keys().filter((key) => /^[cx]$/i.test(key.key)).length, shortcut).toBe(2);
      expect(input.value).toBe("\u200b");

      mocks.sent.length = 0;
      expect(document.execCommand("copy")).toBe(true);
      expect(keys(), shortcut).toEqual([
        { type: "key", action: "down", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
        { type: "key", action: "up", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
      ]);
    }
  });
});

describe("ServerBrowserSurface frames", () => {
  it("reports a connected stream that never delivers a frame until one arrives", async () => {
    setup();
    const onNoFrames = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";

    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-frames")}
        threadId="thread-frames"
        tabId="tab-frames"
        visible
        followSize={false}
        onNoFrames={onNoFrames}
        className="flex-1"
      />,
      { container },
    );

    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    using _timers = fakeTimers();
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => handlers.onConnectedChange(true));
    await act(() => vi.advanceTimersByTime(9_999));
    expect(onNoFrames).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(() => vi.advanceTimersByTime(1));
    expect(onNoFrames).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("not drawing it");

    await act(() => mocks.painted?.());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("waits for a first frame again after the stream switches tabs", async () => {
    setup();
    const onNoFrames = vi.fn();

    const surface = (tabId: string) => (
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-frames")}
        threadId="thread-frames"
        tabId={tabId}
        visible
        followSize={false}
        onNoFrames={onNoFrames}
        className="flex-1"
      />
    );

    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";
    await using screen = await render(surface("tab-first"), { container });
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    await act(() => mocks.painted?.());

    await screen.rerender(surface("tab-second"));
    expect(mocks.createClient).toHaveBeenCalledTimes(2);
    using _timers = fakeTimers();
    await act(() => mocks.createClient.mock.calls.at(-1)![1].onConnectedChange(true));
    await act(() => vi.advanceTimersByTime(10_000));
    expect(onNoFrames).toHaveBeenCalledOnce();
  });
});

describe("ServerBrowserSurface page overlays", () => {
  it("does not bring back a page's pickers after the stream reconnects", async () => {
    setup();
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    const control = { canOperate: true, controller: "you", generation: 1, dialog: null } as const;
    await act(() => {
      handlers.onFileChooser?.({
        multiple: false,
        accept: "",
        uploadUrl: "https://preview.test/upload",
        credentials: false,
      });
      handlers.onSelectMenu?.({
        id: "select-1",
        options: [{ label: "Stale option", disabled: false }],
        selectedIndex: 0,
        x: 10,
        y: 10,
        width: 100,
        height: 20,
      });
    });
    await expect.element(screen.getByText("Choose file")).toBeInTheDocument();
    await expect.element(screen.getByText("Stale option")).toBeInTheDocument();

    await act(() => handlers.onConnectedChange(false));
    await act(() => handlers.onConnectedChange(true));
    await act(() => handlers.onControl?.(control));
    expect(document.body.textContent).not.toContain("Choose file");
    expect(document.body.textContent).not.toContain("Stale option");
  });

  it("drops the file picker when another viewer takes control", async () => {
    setup();
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() =>
      handlers.onFileChooser?.({
        multiple: false,
        accept: "",
        uploadUrl: "https://preview.test/upload",
        credentials: false,
      }),
    );
    await expect.element(screen.getByText("Choose file")).toBeInTheDocument();
    await act(() =>
      handlers.onControl?.({ canOperate: true, controller: "agent", generation: 2, dialog: null }),
    );
    await act(() =>
      handlers.onControl?.({ canOperate: true, controller: "you", generation: 3, dialog: null }),
    );
    expect(document.body.textContent).not.toContain("Choose file");
  });
});
