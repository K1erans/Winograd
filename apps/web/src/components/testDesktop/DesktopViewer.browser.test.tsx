import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { EnvironmentId, type DesktopInput, type DesktopSession } from "@t3tools/contracts";
import { DesktopScreen } from "./DesktopScreen";
import { DeviceDesktop } from "./DeviceDesktop";
import { DesktopKeyboard } from "./DesktopKeyboard";
import { CaptureReview } from "./CaptureReview";
import { createDesktopViewer } from "@t3tools/client-runtime/test-desktop/viewer";
import { render, stubGlobal } from "../../../test/render";

it("drops spectator and stale input after a handoff or reconnect", async () => {
  await using _screen = await render(<canvas data-testid="screen" tabIndex={0} />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing desktop canvas");
  const sent: unknown[] = [];
  let opened = Promise.withResolvers<Socket>();

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onmessage?: (event: { data: string }) => void;
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      opened.resolve(this);
    }
    control(owner: string, generation: number) {
      this.onmessage?.({
        data: JSON.stringify({ type: "control", viewer: "me", owner, generation }),
      });
    }
    send(data: string) {
      sent.push(JSON.parse(data));
    }
    close() {}
  }

  using _socket = stubGlobal("WebSocket", Socket);

  const viewer = createDesktopViewer({
    canvas,
    access: async () => "ws://host/desktop",
    onState: () => {},
    onError: () => {},
  });

  try {
    const first = await opened.promise;
    first.control("me", 1);
    viewer.input({ type: "key", code: "ControlLeft", down: true });
    const transfer = viewer.prepareTransfer();
    first.control("other", 2);
    viewer.input({ type: "text", text: "private" });
    opened = Promise.withResolvers<Socket>();
    viewer.reconnect();
    first.control("me", 3);
    viewer.input({ type: "text", text: "stale" });
    const second = await opened.promise;
    expect(new URL(second.url).searchParams.get("watch")).toBe("1");
    second.control("me", 4);
    transfer({ type: "paste", text: "sensitive" });
    viewer.input({ type: "text", text: "new" });
    expect(sent).toEqual([
      { type: "key", code: "ControlLeft", down: true, generation: 1 },
      { type: "text", text: "new", generation: 4 },
    ]);
  } finally {
    viewer.dispose();
  }
});

it("keeps the recording available for saving until the composer accepts it", async () => {
  const file = new File(["capture"], "desktop.webm", { type: "video/webm" });
  let attempts = 0;
  let dismissed = false;

  await using _screen = await render(
    <CaptureReview
      file={file}
      dismiss={() => {
        dismissed = true;
      }}
      onAttachFile={async (read, accepted) => {
        expect(await read()).toBe(file);

        if (++attempts === 2) accepted?.();
      }}
    />,
  );

  const attach = page.getByRole("button", { name: "Attach to thread" });
  await attach.click();
  expect(dismissed).toBe(false);
  await attach.click();
  expect(dismissed).toBe(true);
});

it("ends device control, clears pixels and never reuses a grant when sharing ends", async () => {
  await using _screen = await render(<canvas tabIndex={0} />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing desktop canvas");
  const opened = Promise.withResolvers<Socket>();
  const sent: unknown[] = [];
  let requests = 0;
  let ended = false;
  let oversized = false;

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      opened.resolve(this);
    }
    send(data: string) {
      sent.push(JSON.parse(data));
    }
    close() {}
  }

  using _socket = stubGlobal("WebSocket", Socket);

  const viewer = createDesktopViewer({
    canvas,
    access: async () => {
      requests++;

      return "ws://host/device-ticket";
    },
    onState: () => {},
    onError: () => {},
    device: {
      disconnect: () => {
        ended = true;
      },
      textLimit: () => {
        oversized = true;
      },
    },
  });

  try {
    const socket = await opened.promise;

    const grant = {
      data: JSON.stringify({ type: "control", viewer: "me", owner: "me", generation: 1 }),
    };

    socket.onmessage?.(grant);
    viewer.input({ type: "text", text: "x".repeat(257) });
    expect(oversized).toBe(true);
    viewer.input({ type: "text", text: "hello" });
    viewer.input({ type: "copy" });
    const ctx = canvas.getContext("2d");

    if (!ctx) throw new Error("Missing canvas context");
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 1, 1);
    socket.onclose?.();
    socket.onmessage?.(grant);
    viewer.input({ type: "text", text: "late" });
    viewer.reconnect();
    expect(ended).toBe(true);
    expect(requests).toBe(1);
    expect(ctx.getImageData(0, 0, 1, 1).data[0]).toBe(0);
    expect(sent).toEqual([{ type: "text", text: "hello", generation: 1 }]);
  } finally {
    viewer.dispose();
  }
});

vi.mock("~/state/testDesktop", () => ({
  desktopUrl: async (_host: string, id: string) => "ws://fixture/" + id,
}));

it("requires approval and an explicit connection to the displayed host monitor", async () => {
  const requests: unknown[] = [];
  const id = "device-bdc6938e-41c0-4bdb-933c-26dc9c0e3bc3";
  const opened = Promise.withResolvers<string>();
  let switchedTabs = false;
  let trusted = false;
  let closed = false;

  class Socket {
    constructor(url: string) {
      opened.resolve(url);
    }
    close() {
      closed = true;
    }
  }

  using _socket = stubGlobal("WebSocket", Socket);

  await using _screen = await render(
    <DeviceDesktop
      host="Fixture"
      environmentId={EnvironmentId.make("local")}
      pending={false}
      error={null}
      run={async (action) => {
        requests.push(action);
        const device = { code: "123456", display: "eDP-1", detail: "" };

        if (action.kind === "deviceAccess") return { device: { ...device, status: "busy" } };

        if (action.kind === "deviceConnect") {
          if (!switchedTabs) {
            switchedTabs = true;
            document.dispatchEvent(new Event("visibilitychange"));
          }

          return { id };
        }

        return { device: { ...device, status: trusted ? "ready" : "approval" } };
      }}
    />,
  );

  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await expect.element(page.getByText("Fixture · eDP-1")).toBeVisible();
  await expect.element(page.getByText("123456")).toBeVisible();
  expect(button("Connect").query()).toBeNull();
  await button("Open permissions on host").click();
  trusted = true;
  await button("Check again").click();
  await expect.element(button("Connect")).toBeVisible();
  expect(requests).toEqual([
    { kind: "deviceStatus" },
    { kind: "deviceAccess" },
    { kind: "deviceStatus" },
  ]);
  await button("Connect").click();
  expect(switchedTabs).toBe(true);
  expect(document.querySelector("canvas")).toBeNull();
  await button("Connect").click();
  expect(await opened.promise).toBe("ws://fixture/" + id);
  expect(requests.at(-1)).toEqual({ kind: "deviceConnect", display: "eDP-1" });
  expect(button("Desktop tools").query()).toBeNull();
  await button("Disconnect").click();
  await expect.element(page.getByText("Device Desktop disconnected.")).toBeVisible();
  expect(closed).toBe(true);
  expect(document.querySelector("canvas")).toBeNull();
});

it("acknowledges video only after paint and returns to JPEG when the browser decoder fails", async () => {
  await using _screen = await render(<canvas data-testid="video" />);
  const canvas = document.querySelector("canvas");

  if (!canvas) throw new Error("Missing canvas");
  const sent: unknown[] = [];
  const opened = Promise.withResolvers<Socket>();
  let output: VideoFrameOutputCallback | undefined;
  let decoded = 0;

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    onmessage?: (event: { data: ArrayBuffer | string }) => void;
    constructor() {
      opened.resolve(this);
    }
    send(data: string) {
      sent.push(JSON.parse(data));
    }
    close() {}
  }

  class Decoder {
    state: CodecState = "unconfigured";
    static isConfigSupported() {
      return Promise.resolve({ supported: true });
    }
    constructor(init: VideoDecoderInit) {
      output = init.output;
    }
    configure({ codec }: VideoDecoderConfig) {
      if (codec.startsWith("av01")) throw new Error("AV1 hardware unavailable");
      this.state = "configured";
    }
    decode() {
      if (decoded++ >= 2) throw new Error("Decoder unavailable");
    }
    close() {
      this.state = "closed";
    }
  }

  using _socket = stubGlobal("WebSocket", Socket);
  using _decoder = stubGlobal("VideoDecoder", Decoder);

  const viewer = createDesktopViewer({
    canvas,
    video: true,
    access: async () => "ws://host/desktop",
    onState: () => {},
    onError: () => {},
  });

  try {
    const socket = await opened.promise;
    socket.onopen?.();
    expect(sent).toContainEqual({ type: "video", codec: "av1" });

    const packet = Uint8Array.of(
      3,
      0,
      0,
      0,
      9,
      0,
      31,
      0,
      24,
      0,
      0,
      1,
      0x67,
      0x42,
      0xe0,
      0x1e,
      0,
      0,
      1,
      0x65,
      1,
    );

    const av1 = packet.slice();
    av1[0] = 4;
    const offered = sent.length;
    socket.onmessage?.({ data: av1.buffer });
    socket.onmessage?.({ data: av1.buffer });
    expect(sent.slice(offered)).toEqual([{ type: "video", codec: "h264" }]);
    socket.onmessage?.({ data: packet.buffer });
    expect(sent.slice(offered)).toEqual([{ type: "video", codec: "h264" }]);
    const source = document.createElement("canvas");
    source.width = 32;
    source.height = 24;
    const ctx = source.getContext("2d")!;
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 32, 24);
    const frame = new VideoFrame(source, { timestamp: 9 });
    output?.(frame);
    expect(frame.codedWidth).toBe(0);
    expect(canvas.width).toBe(31);
    expect(canvas.getContext("2d")!.getImageData(5, 5, 1, 1).data[0]).toBe(255);
    expect(sent.at(-1)).toBe(9);

    packet[4] = 10;
    socket.onmessage?.({ data: Uint8Array.of(6).buffer });
    socket.onmessage?.({ data: packet.buffer });
    source.width = 16;
    source.height = 12;
    ctx.fillStyle = "blue";
    ctx.fillRect(0, 0, 16, 12);
    output?.(new VideoFrame(source, { timestamp: 10 }));
    expect(canvas.getContext("2d")!.getImageData(30, 23, 1, 1).data[2]).toBe(255);
    expect(sent.at(-1)).toEqual({ type: "ack", frame: 10, deliveryMs: expect.any(Number) });
    socket.onmessage?.({
      data: JSON.stringify({ type: "control", viewer: "me", owner: "me", generation: 1 }),
    });
    const box = canvas.getBoundingClientRect();
    canvas.dispatchEvent(
      new PointerEvent("pointermove", {
        clientX: box.right,
        clientY: box.bottom,
        pointerType: "mouse",
      }),
    );
    // A move goes out on the next animation frame.
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: "pointer", x: 30, y: 23 }));
    const before = sent.length;
    packet[4] = 11;
    socket.onmessage?.({ data: packet.buffer });
    socket.onmessage?.({ data: packet.buffer });
    expect(sent.slice(before)).toEqual([{ type: "video", codec: "jpeg" }]);
  } finally {
    viewer.dispose();
  }
});

it("confirms remote revocation and refreshes desktop approvals without connecting", async () => {
  const requests: unknown[] = [];
  const id = "a".repeat(64);

  await using _screen = await render(
    <DeviceDesktop
      host="Fixture"
      environmentId={EnvironmentId.make("local")}
      pending={false}
      error={null}
      run={async (action) => {
        requests.push(action);
        const device = { code: "", display: "fixture", detail: "" };

        return action.kind === "deviceStatus"
          ? {
              device: {
                ...device,
                status: "ready",
                clients: [{ id, name: "Laptop", current: true }],
              },
            }
          : { device: { ...device, status: "disabled" } };
      }}
    />,
  );

  const revoke = page.getByRole("button", { name: "Revoke access" });
  await expect.element(page.getByText("Laptop · This device")).toBeVisible();
  await revoke.click();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(requests).toHaveLength(1);
  await revoke.click();
  await revoke.click();
  await expect.element(page.getByText("Trusted desktop clients")).not.toBeInTheDocument();
  expect(requests).toEqual([{ kind: "deviceStatus" }, { kind: "deviceRevoke", id }]);
});

it("sends the desktop decision only after the approver submits the requesting device code", async () => {
  const requests: unknown[] = [];
  const id = "868140ec-422c-4e7a-bf79-395138ccb846";

  await using _screen = await render(
    <DeviceDesktop
      host="Fixture"
      environmentId={EnvironmentId.make("local")}
      pending={false}
      error={null}
      run={async (action) => {
        requests.push(action);

        return {
          device: {
            status: "ready",
            display: "fixture",
            code: "",
            detail: "",
            requests: action.kind === "deviceStatus" ? [{ id, name: "Phone" }] : [],
          },
        };
      }}
    />,
  );

  const code = page.getByRole("textbox", { name: "Client code" });
  await code.fill("1234-5678-ABCD");
  expect(requests).toEqual([{ kind: "deviceStatus" }]);
  await page.getByRole("button", { name: "Approve access" }).click();
  await expect.element(page.getByText("Desktop access requests (0)")).toBeVisible();
  expect(requests.at(-1)).toEqual({ kind: "deviceApprove", id, code: "1234-5678-ABCD" });
});

it("shows a pending remote request separately from local approval and never starts a stream", async () => {
  const actions: string[] = [];

  await using _screen = await render(
    <DeviceDesktop
      host="Fixture"
      environmentId={EnvironmentId.make("local")}
      pending={false}
      error={null}
      run={async ({ kind }) => {
        actions.push(kind);
        const pending = kind === "deviceRequest";

        return {
          device: {
            status: "approval",
            display: "fixture",
            detail: "",
            remote: pending ? "pending" : "available",
            code: pending ? "1111-2222-3333" : "fixture",
          },
        };
      }}
    />,
  );

  await page.getByRole("button", { name: "Request remote approval" }).click();
  await expect.element(page.getByText("1111-2222-3333")).toBeVisible();
  expect(page.getByRole("button", { name: "Open permissions on host" }).query()).toBeNull();
  expect(actions).toEqual(["deviceStatus", "deviceRequest"]);
});

it("takes control without a remote click, locks system keys only in full screen and types from the soft keyboard", async () => {
  const sent: { type: string }[] = [];
  const opened = Promise.withResolvers<Socket>();
  const lock = vi.fn(async () => {});
  const unlock = vi.fn();

  class Socket {
    static OPEN = 1;
    readyState = 1;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      opened.resolve(this);
    }
    control(owner: string | null, generation: number) {
      this.onmessage?.({
        data: JSON.stringify({ type: "control", viewer: "me", owner, generation }),
      });
    }
    send(data: string) {
      sent.push(JSON.parse(data));
    }
    close() {}
  }

  using _socket = stubGlobal("WebSocket", Socket);
  Object.defineProperty(navigator, "keyboard", { value: { lock, unlock }, configurable: true });
  using _keyboard = { [Symbol.dispose]: () => Reflect.deleteProperty(navigator, "keyboard") };

  // SAFETY: DesktopScreen reads only these fields of its session.
  const session = {
    id: "bdc6938e-41c0-4bdb-933c-26dc9c0e3bc3",
    name: "Fixture",
    build: "1",
    log: "",
    width: 1600,
    height: 900,
  } as DesktopSession;

  await using _screen = await render(
    <DesktopScreen
      session={session}
      environmentId={EnvironmentId.make("local")}
      visible
      onAttachFile={undefined}
      onCapture={() => {}}
    />,
  );

  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const canvas = page.getByLabelText("Desktop screen");
  const screen = document.querySelector("canvas")!;
  await expect.element(page.getByText("Connecting…")).toBeVisible();
  expect(button("Disconnected · Reconnect").query()).toBeNull();
  expect([screen.width, screen.height]).toEqual([1600, 900]);

  const socket = await opened.promise;
  socket.control(null, 1);
  await button("Take control").click();
  socket.control("me", 2);
  await expect.element(canvas).toHaveFocus();
  expect(sent.filter((message) => message.type === "pointer")).toEqual([]);

  await button("Full screen").click();
  await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(1));
  socket.control("other", 3);
  await vi.waitFor(() => expect(unlock).toHaveBeenCalledTimes(1));
  socket.control("me", 4);
  await vi.waitFor(() => expect(lock).toHaveBeenCalledTimes(2));
  await document.exitFullscreen();
  await vi.waitFor(() => expect(unlock).toHaveBeenCalledTimes(2));
  await expect.element(canvas).toHaveFocus();

  await button("Keyboard").click();
  const field = page.getByRole("textbox", { name: "Type on the desktop" });
  await expect.element(field).toHaveFocus();
  sent.length = 0;
  await userEvent.keyboard("hi");
  await button("Ctrl").click();
  await expect.element(button("Ctrl")).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("c");
  await button("Esc").click();
  await button("Left arrow").click();
  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveValue("");
  const key = (code: string, down: boolean) => ({ type: "key", code, down, generation: 4 });
  expect(sent).toEqual([
    { type: "text", text: "h", generation: 4 },
    { type: "text", text: "i", generation: 4 },
    key("ControlLeft", true),
    key("KeyC", true),
    key("KeyC", false),
    key("ControlLeft", false),
    key("Escape", true),
    key("Escape", false),
    key("ArrowLeft", true),
    key("ArrowLeft", false),
  ]);

  socket.onclose?.();
  await expect.element(button("Disconnected · Reconnect")).toBeVisible();
});

it("sends deletes, autocorrect and sticky shortcuts on punctuation from the soft keyboard", async () => {
  const sent: DesktopInput[] = [];
  await using screen = await render(<DesktopKeyboard input={(event) => sent.push(event)} />);
  const field = screen.container.querySelector("textarea")!;
  const ctrl = screen.getByRole("button", { name: "Ctrl", exact: true });

  const input = (inputType: string, data: string | null = null) =>
    field.dispatchEvent(new InputEvent("beforeinput", { inputType, data, cancelable: true }));

  const press = (code: string) => [
    { type: "key", code, down: true },
    { type: "key", code, down: false },
  ];

  const shortcut = (code: string) => [
    { type: "key", code: "ControlLeft", down: true },
    ...press(code),
    { type: "key", code: "ControlLeft", down: false },
  ];

  await expect.element(field).toHaveFocus();
  await userEvent.keyboard("{Delete}");
  input("deleteContentForward");
  input("deleteWordBackward");
  input("deleteWordForward");
  input("insertReplacementText", "word");
  await ctrl.click();
  await userEvent.keyboard(" ");
  await ctrl.click();
  await userEvent.keyboard("-");
  await ctrl.click();
  await userEvent.keyboard("?");
  await ctrl.click();
  await userEvent.keyboard("é");

  expect(sent).toEqual([
    ...press("Delete"),
    ...press("Delete"),
    ...shortcut("Backspace"),
    ...shortcut("Delete"),
    { type: "text", text: "word" },
    ...shortcut("Space"),
    ...shortcut("Minus"),
    ...shortcut("Slash"),
    { type: "text", text: "é" },
  ]);
  await expect.element(ctrl).toHaveAttribute("aria-pressed", "false");
});
