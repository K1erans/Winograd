import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as DesktopLocalLauncher from "../../shell/DesktopLocalLauncher.ts";
import {
  copyLocalPath,
  openLocalPath,
  openLocalProfile,
  openLocalTerminal,
  probeLocalEditors,
} from "./localLauncher.ts";

describe("localLauncher IPC methods", () => {
  it.effect(
    "maps service calls and typed failures into structured IPC results without local backend",
    () =>
      Effect.gen(function* () {
        const editors = yield* probeLocalEditors.handler(undefined);
        assert.deepStrictEqual(editors, ["vscode", "file-manager"]);

        const opened = yield* openLocalPath.handler({
          path: "/work/project",
          editor: "vscode",
        });

        assert.deepStrictEqual(opened, { ok: true });

        const missing = yield* openLocalPath.handler({
          path: "/work/missing",
          editor: "file-manager",
          reveal: true,
        });

        assert.deepStrictEqual(missing, {
          ok: false,
          code: "missing-target",
          message: "No local file or folder exists at the requested path.",
        });

        const copied = yield* copyLocalPath.handler("/work/project/README.md");
        assert.deepStrictEqual(copied, { ok: true });

        const invalidCopy = yield* copyLocalPath.handler("relative/path");
        assert.deepStrictEqual(invalidCopy, {
          ok: false,
          code: "invalid-path",
          message: "Local path must be an absolute path.",
        });

        const termMissing = yield* openLocalTerminal.handler({ path: "/work/project" });
        assert.deepStrictEqual(termMissing, {
          ok: false,
          code: "command-not-found",
          message: "No supported local terminal emulator was found on PATH.",
        });

        const profileOpened = yield* openLocalProfile.handler({
          path: "/work/project/index.ts",
          profileId: "emacs",
          isFile: true,
        });

        assert.deepStrictEqual(profileOpened, { ok: true });

        const profileMissing = yield* openLocalProfile.handler({
          path: "/work/project/index.ts",
          profileId: "unknown",
        });

        assert.deepStrictEqual(profileMissing, {
          ok: false,
          code: "profile-not-found",
          message:
            "Custom terminal or editor profile 'unknown' was not found in local Desktop settings.",
        });
      }).pipe(
        Effect.provideService(DesktopLocalLauncher.DesktopLocalLauncher, {
          probeEditors: Effect.succeed(["vscode", "file-manager"] as const),
          openPath: (input) =>
            input.path === "/work/missing"
              ? Effect.fail(
                  new DesktopLocalLauncher.DesktopLocalLauncherTargetMissingError({
                    targetKind: "file-manager",
                  }),
                )
              : Effect.void,
          openProfile: (input) =>
            input.profileId === "emacs"
              ? Effect.void
              : Effect.fail(
                  new DesktopLocalLauncher.DesktopLocalLauncherProfileNotFoundError({
                    profileId: input.profileId,
                  }),
                ),
          copyPath: (targetPath) =>
            targetPath.startsWith("/")
              ? Effect.void
              : Effect.fail(
                  new DesktopLocalLauncher.DesktopLocalLauncherInvalidPathError({
                    reason: "not-absolute",
                  }),
                ),
          openInTerminal: () =>
            Effect.fail(
              new DesktopLocalLauncher.DesktopLocalLauncherCommandNotFoundError({
                targetKind: "terminal",
              }),
            ),
        }),
      ),
  );
});
