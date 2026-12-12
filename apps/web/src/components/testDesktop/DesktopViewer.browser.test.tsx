import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId } from "@t3tools/contracts";
import { DeviceDesktop } from "./DeviceDesktop";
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
