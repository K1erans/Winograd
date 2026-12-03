import * as C from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLocalLauncher from "../../shell/DesktopLocalLauncher.ts";
import * as Ch from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const ERR_CODES = {
  DesktopLocalLauncherInvalidPathError: "invalid-path",
  DesktopLocalLauncherTargetMissingError: "missing-target",
  DesktopLocalLauncherCommandNotFoundError: "command-not-found",
  DesktopLocalLauncherProfileNotFoundError: "profile-not-found",
  DesktopLocalLauncherUnsupportedEditorError: "unsupported-editor",
  DesktopLocalLauncherUnsupportedTargetError: "unsupported-target",
  DesktopLocalLauncherSpawnError: "launch-failed",
} as const;

const mapErrors = <R>(
  effect: Effect.Effect<void, DesktopLocalLauncher.DesktopLocalLauncherError, R>,
): Effect.Effect<C.DesktopLocalLauncherResult, never, R> =>
  effect.pipe(
    Effect.as<C.DesktopLocalLauncherResult>({ ok: true }),
    Effect.catch((e) =>
      Effect.succeed<C.DesktopLocalLauncherResult>({
        ok: false,
        code: ERR_CODES[e._tag],
        message: e.message,
      }),
    ),
  );

const launcherMethod = <const Channel extends string, P extends Schema.Top>(
  channel: Channel,
  name: string,
  payload: P,
  run: (
    l: DesktopLocalLauncher.DesktopLocalLauncher["Service"],
    input: P["Type"],
  ) => Effect.Effect<void, DesktopLocalLauncher.DesktopLocalLauncherError>,
) =>
  DesktopIpc.makeIpcMethod({
    channel,
    payload,
    result: C.DesktopLocalLauncherResultSchema,
    handler: Effect.fn(`desktop.ipc.localLauncher.${name}`)(function* (input) {
      return yield* mapErrors(run(yield* DesktopLocalLauncher.DesktopLocalLauncher, input));
    }),
  });

export const LOCAL_LAUNCHER_IPC_METHODS = [
  DesktopIpc.makeIpcMethod({
    channel: Ch.LOCAL_LAUNCHER_PROBE_EDITORS_CHANNEL,
    payload: Schema.Undefined,
    result: Schema.Array(C.EditorId),
    handler: Effect.fn("desktop.ipc.localLauncher.probeEditors")(function* () {
      return yield* (yield* DesktopLocalLauncher.DesktopLocalLauncher).probeEditors;
    }),
  }),
  launcherMethod(
    Ch.LOCAL_LAUNCHER_OPEN_PATH_CHANNEL,
    "openPath",
    C.DesktopOpenLocalPathInputSchema,
    (l, i) => l.openPath(i),
  ),
  launcherMethod(
    Ch.LOCAL_LAUNCHER_OPEN_PROFILE_CHANNEL,
    "openProfile",
    C.DesktopOpenLocalProfileInputSchema,
    (l, i) => l.openProfile(i),
  ),
  launcherMethod(Ch.LOCAL_LAUNCHER_COPY_PATH_CHANNEL, "copyPath", C.TrimmedNonEmptyString, (l, p) =>
    l.copyPath(p),
  ),
  launcherMethod(
    Ch.LOCAL_LAUNCHER_OPEN_TERMINAL_CHANNEL,
    "openInTerminal",
    C.DesktopOpenLocalTerminalInputSchema,
    (l, i) => l.openInTerminal(i),
  ),
] as const;

export const [
  probeLocalEditors,
  openLocalPath,
  openLocalProfile,
  copyLocalPath,
  openLocalTerminal,
] = LOCAL_LAUNCHER_IPC_METHODS;
