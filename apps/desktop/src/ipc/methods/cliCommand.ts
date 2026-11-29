import { DesktopCliCommandStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopCliCommand from "../../app/DesktopCliCommand.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getCliCommandState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLI_COMMAND_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopCliCommandStateSchema,
  handler: Effect.fn("desktop.ipc.cliCommand.getState")(function* () {
    return yield* (yield* DesktopCliCommand.DesktopCliCommand).state;
  }),
});

export const installCliCommand = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLI_COMMAND_INSTALL_CHANNEL,
  payload: Schema.Void,
  result: DesktopCliCommandStateSchema,
  handler: Effect.fn("desktop.ipc.cliCommand.install")(function* () {
    return yield* (yield* DesktopCliCommand.DesktopCliCommand).install;
  }),
});

export const uninstallCliCommand = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLI_COMMAND_UNINSTALL_CHANNEL,
  payload: Schema.Void,
  result: DesktopCliCommandStateSchema,
  handler: Effect.fn("desktop.ipc.cliCommand.uninstall")(function* () {
    return yield* (yield* DesktopCliCommand.DesktopCliCommand).uninstall;
  }),
});

export const addCliCommandToPath = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLI_COMMAND_ADD_TO_PATH_CHANNEL,
  payload: Schema.Void,
  result: DesktopCliCommandStateSchema,
  handler: Effect.fn("desktop.ipc.cliCommand.addToPath")(function* () {
    return yield* (yield* DesktopCliCommand.DesktopCliCommand).addToPath;
  }),
});
