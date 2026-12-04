import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as L from "../../shell/DesktopLocalLauncher.ts";
import {
  copyLocalPath,
  openLocalPath,
  openLocalProfile,
  openLocalTerminal,
  probeLocalEditors,
} from "./localLauncher.ts";

const OK = { ok: true } as const;
const fail = (code: string, message: string) => ({ ok: false, code, message });

describe("localLauncher IPC methods", () => {
  it.effect(
    "maps service calls and typed failures into structured IPC results without local backend",
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* probeLocalEditors.handler(undefined), [
          "vscode",
          "file-manager",
        ]);

        const cases = [
          [yield* openLocalPath.handler({ path: "/work/project", editor: "vscode" }), OK],
          [
            yield* openLocalPath.handler({
              path: "/work/missing",
              editor: "file-manager",
              reveal: true,
            }),
            fail("missing-target", "No local file or folder exists at the requested path."),
          ],
          [yield* copyLocalPath.handler("/work/project/README.md"), OK],
          [
            yield* copyLocalPath.handler("relative/path"),
            fail("invalid-path", "Local path must be an absolute path."),
          ],
          [
            yield* openLocalTerminal.handler({ path: "/work/project" }),
            fail("command-not-found", "No supported local terminal emulator was found on PATH."),
          ],
          [
            yield* openLocalProfile.handler({
              path: "/work/project/index.ts",
              profileId: "emacs",
              isFile: true,
            }),
            OK,
          ],
          [
            yield* openLocalProfile.handler({
              path: "/work/project/index.ts",
              profileId: "unknown",
            }),
            fail(
              "profile-not-found",
              "Custom terminal or editor profile 'unknown' was not found in local Desktop settings.",
            ),
          ],
        ] as const;

        for (const [got, exp] of cases) assert.deepStrictEqual(got, exp);
      }).pipe(
        Effect.provideService(L.DesktopLocalLauncher, {
          probeEditors: Effect.succeed(["vscode", "file-manager"] as const),
          openPath: (i) =>
            i.path === "/work/missing"
              ? Effect.fail(
                  new L.DesktopLocalLauncherTargetMissingError({ targetKind: "file-manager" }),
                )
              : Effect.void,
          openProfile: (i) =>
            i.profileId === "emacs"
              ? Effect.void
              : Effect.fail(
                  new L.DesktopLocalLauncherProfileNotFoundError({ profileId: i.profileId }),
                ),
          copyPath: (p) =>
            p.startsWith("/")
              ? Effect.void
              : Effect.fail(new L.DesktopLocalLauncherInvalidPathError({ reason: "not-absolute" })),
          openInTerminal: () =>
            Effect.fail(new L.DesktopLocalLauncherCommandNotFoundError({ targetKind: "terminal" })),
        }),
      ),
  );
});
