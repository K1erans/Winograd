import {
  DesktopUpdateActionResultSchema,
  DesktopUpdateChannelSchema,
  DesktopUpdateCheckResultSchema,
  DesktopUpdateStateSchema,
} from "@t3tools/contracts/ipc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import { ElectronApp } from "../../electron/ElectronApp.ts";
import * as DesktopUpdates from "../../updates/DesktopUpdates.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const installAppIdleMonitor = Effect.fn("desktop.ipc.updates.installAppIdleMonitor")(
  function* () {
    const app = yield* ElectronApp;
    const ipc = yield* DesktopIpc.DesktopIpc;
    const clock = yield* Clock.Clock;
    let lastInputAt = clock.currentTimeMillisUnsafe();

    const markActive = () => {
      lastInputAt = clock.currentTimeMillisUnsafe();
    };

    // Browser guests and popups receive input outside the main renderer. Keep only the timestamp.
    yield* app.on("browser-window-focus", markActive);
    yield* app.on(
      "web-contents-created",
      (_event: Electron.Event, contents: Electron.WebContents) => {
        contents.on("input-event", (_, input) => {
          switch (input.type) {
            case "rawKeyDown":
            case "keyDown":
            case "mouseDown":
            case "mouseMove":
            case "mouseWheel":
            case "gestureScrollUpdate":
            case "touchStart":
            case "pointerDown":
              markActive();
          }
        });
      },
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: IpcChannels.APP_IDLE_MS_CHANNEL,
        payload: Schema.Void,
        result: Schema.Finite,
        handler: () => Effect.sync(() => clock.currentTimeMillisUnsafe() - lastInputAt),
      }),
    );
  },
);

export const getUpdateState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.updates.getState")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.getState;
  }),
});

export const setUpdateChannel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_SET_CHANNEL_CHANNEL,
  payload: Schema.Struct({
    channel: DesktopUpdateChannelSchema,
    minimumVersion: Schema.optional(Schema.String),
  }),
  result: DesktopUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.updates.setChannel")(function* ({ channel, minimumVersion }) {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.setChannel(channel, { minimumVersion });
  }),
});

export const downloadUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_DOWNLOAD_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateActionResultSchema,
  handler: Effect.fn("desktop.ipc.updates.download")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.download;
  }),
});

export const installUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_INSTALL_CHANNEL,
  /** A version installs only that downloaded build, never one that replaced it. */
  payload: Schema.Union([
    Schema.UndefinedOr(Schema.String),
    Schema.Struct({
      expectedVersion: Schema.optionalKey(Schema.String),
      allowRedownload: Schema.optionalKey(Schema.Boolean),
    }),
  ]),
  result: DesktopUpdateActionResultSchema,
  handler: Effect.fn("desktop.ipc.updates.install")(function* (input) {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    const expectedVersion = typeof input === "object" ? input.expectedVersion : input;
    const allowRedownload = typeof input === "object" ? input.allowRedownload : undefined;
    if (expectedVersion === undefined && allowRedownload === undefined) {
      return yield* updates.install;
    }
    const { accepted, completed, state } = yield* updates.installPrepared(
      expectedVersion,
      allowRedownload === undefined ? undefined : { allowRedownload },
    );
    return { accepted, completed, state };
  }),
});

export const checkForUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_CHECK_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateCheckResultSchema,
  handler: Effect.fn("desktop.ipc.updates.check")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.check("web-ui");
  }),
});
