import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as DesktopSnapShot from "../../snapShot/DesktopSnapShot.ts";
import { previewSnapShotConfig, applySnapShotConfig } from "./snapShot.ts";

describe("window capture IPC", () => {
  const configPreview = {
    id: "12345678-1234-1234-1234-123456789abc",
    path: "/config/niri/config.kdl",
    resolvedPath: "/config/niri/config.kdl",
    before: "binds {}\n",
    after: "binds {\n}\n",
    shortcut: "Ctrl+Shift+2",
    operation: "install" as const,
  };

  const makeMainWindow = (id: number): Electron.BrowserWindow => {
    const webContents: Partial<Electron.WebContents> = { id };

    const window: Partial<Electron.BrowserWindow> = {
      // SAFETY: snapShot IPC handlers only compare event.sender.id against webContents.id.
      webContents: webContents as Electron.WebContents,
    };

    // SAFETY: snapShot IPC handlers only access main.webContents.id.
    return window as Electron.BrowserWindow;
  };

  it.effect("requires a trusted renderer for both config read and write approval", () => {
    const calls: string[] = [];

    return Effect.gen(function* () {
      const request = { operation: "install" as const, chooseFile: false };

      const untrustedRead = yield* Effect.exit(
        previewSnapShotConfig.handler(request, { sender: { id: 8 } }),
      );

      const untrustedWrite = yield* Effect.exit(
        applySnapShotConfig.handler(configPreview.id, { sender: { id: 8 } }),
      );

      assert(Exit.isFailure(untrustedRead));
      assert(Exit.isFailure(untrustedWrite));
      assert.deepEqual(calls, []);
      yield* previewSnapShotConfig.handler(request, { sender: { id: 7 } });
      assert.deepEqual(calls, ["read"]);
      yield* applySnapShotConfig.handler(configPreview.id, { sender: { id: 7 } });
      assert.deepEqual(calls, ["read", configPreview.id]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ElectronWindow.ElectronWindow, {
            main: Effect.succeedSome(makeMainWindow(7)),
          }),
          Layer.mock(DesktopSnapShot.DesktopSnapShot, {
            previewConfig: () =>
              Effect.sync(() => {
                calls.push("read");

                return configPreview;
              }),
            applyConfig: (id: string) =>
              Effect.sync(() => {
                calls.push(id);

                return { backupPath: null, warning: null };
              }),
          }),
          Layer.mock(ElectronDialog.ElectronDialog, {}),
        ),
      ),
    );
  });
});
