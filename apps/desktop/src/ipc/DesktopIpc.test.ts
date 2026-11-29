import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

it.effect("answers only the main window's top frame", () =>
  Effect.gen(function* () {
    const mainFrame = {};
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();

    const mainWebContents: Partial<Electron.WebContents> = {
      id: 1,
      // SAFETY: ElectronWebContents.mainFrame is compared by reference in DesktopIpc.layer.
      mainFrame: mainFrame as Electron.WebFrameMain,
    };

    const mainWindow: Partial<Electron.BrowserWindow> = {
      // SAFETY: DesktopIpc.layer only inspects main.webContents.id and mainFrame.
      webContents: mainWebContents as Electron.WebContents,
    };

    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }).pipe(
          Layer.provide(
            Layer.mock(ElectronWindow.ElectronWindow, {
              // SAFETY: DesktopIpc.layer only reads webContents from the main BrowserWindow.
              main: Effect.succeedSome(mainWindow as Electron.BrowserWindow),
            }),
          ),
        ),
      ),
    );

    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );
    yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });

    const senders = {
      app: { sender: { id: 1 }, senderFrame: mainFrame },
      appSubframe: { sender: { id: 1 }, senderFrame: {} },
      previewGuest: { sender: { id: 2 }, senderFrame: {} },
    };

    const results = Object.fromEntries(
      yield* Effect.forEach(Object.entries(senders), ([name, sender]) =>
        Effect.gen(function* () {
          const event: DesktopIpc.DesktopIpcSyncEvent = { ...sender, returnValue: "unset" };
          sync.get("token-sync")!(event);

          const invokeResult = yield* Effect.promise(() =>
            Promise.resolve(invoke.get("token")!(sender, undefined)).catch(() => "rejected"),
          );

          return [name, [invokeResult, event.returnValue]] as const;
        }),
      ),
    );

    assert.deepEqual(results, {
      app: ["secret", "secret"],
      appSubframe: ["rejected", undefined],
      previewGuest: ["rejected", undefined],
    });
  }),
);
