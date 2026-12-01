import {
  DesktopLocalLauncherResultSchema,
  DesktopOpenLocalPathInputSchema,
  DesktopOpenLocalProfileInputSchema,
  DesktopOpenLocalTerminalInputSchema,
  EditorId,
  TrimmedNonEmptyString,
  type DesktopLocalLauncherResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLocalLauncher from "../../shell/DesktopLocalLauncher.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const mapLauncherErrors = <R>(
  effect: Effect.Effect<void, DesktopLocalLauncher.DesktopLocalLauncherError, R>,
): Effect.Effect<DesktopLocalLauncherResult, never, R> =>
  effect.pipe(
    Effect.as<DesktopLocalLauncherResult>({ ok: true }),
    Effect.catchTags({
      DesktopLocalLauncherInvalidPathError: (error) =>
        Effect.succeed<DesktopLocalLauncherResult>({
          ok: false,
          code: "invalid-path",
          message: error.message,
        }),
      DesktopLocalLauncherTargetMissingError: (error) =>
        Effect.succeed<DesktopLocalLauncherResult>({
          ok: false,
          code: "missing-target",
          message: error.message,
        }),
      DesktopLocalLauncherCommandNotFoundError: (error) =>
        Effect.succeed<DesktopLocalLauncherResult>({
          ok: false,
          code: "command-not-found",
          message: error.message,
        }),
      DesktopLocalLauncherProfileNotFoundError: (error) =>
        Effect.succeed<DesktopLocalLauncherResult>({
          ok: false,
          code: "profile-not-found",
          message: error.message,
        }),
      DesktopLocalLauncherUnsupportedEditorError: (error) =>
        Effect.succeed<DesktopLocalLauncherResult>({
          ok: false,
          code: "unsupported-editor",
          message: error.message,
        }),
      DesktopLocalLauncherUnsupportedTargetError: (error) =>
        Effect.succeed<DesktopLocalLauncherResult>({
          ok: false,
          code: "unsupported-target",
          message: error.message,
        }),
      DesktopLocalLauncherSpawnError: (error) =>
        Effect.succeed<DesktopLocalLauncherResult>({
          ok: false,
          code: "launch-failed",
          message: error.message,
        }),
    }),
  );

export const probeLocalEditors = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_LAUNCHER_PROBE_EDITORS_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Array(EditorId),
  handler: Effect.fn("desktop.ipc.localLauncher.probeEditors")(function* () {
    const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;

    return yield* launcher.probeEditors;
  }),
});

export const openLocalPath = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_LAUNCHER_OPEN_PATH_CHANNEL,
  payload: DesktopOpenLocalPathInputSchema,
  result: DesktopLocalLauncherResultSchema,
  handler: Effect.fn("desktop.ipc.localLauncher.openPath")(function* (input) {
    const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;

    return yield* mapLauncherErrors(launcher.openPath(input));
  }),
});

export const openLocalProfile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_LAUNCHER_OPEN_PROFILE_CHANNEL,
  payload: DesktopOpenLocalProfileInputSchema,
  result: DesktopLocalLauncherResultSchema,
  handler: Effect.fn("desktop.ipc.localLauncher.openProfile")(function* (input) {
    const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;

    return yield* mapLauncherErrors(launcher.openProfile(input));
  }),
});

export const copyLocalPath = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_LAUNCHER_COPY_PATH_CHANNEL,
  payload: TrimmedNonEmptyString,
  result: DesktopLocalLauncherResultSchema,
  handler: Effect.fn("desktop.ipc.localLauncher.copyPath")(function* (targetPath) {
    const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;

    return yield* mapLauncherErrors(launcher.copyPath(targetPath));
  }),
});

export const openLocalTerminal = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_LAUNCHER_OPEN_TERMINAL_CHANNEL,
  payload: DesktopOpenLocalTerminalInputSchema,
  result: DesktopLocalLauncherResultSchema,
  handler: Effect.fn("desktop.ipc.localLauncher.openInTerminal")(function* (input) {
    const launcher = yield* DesktopLocalLauncher.DesktopLocalLauncher;

    return yield* mapLauncherErrors(launcher.openInTerminal(input));
  }),
});
