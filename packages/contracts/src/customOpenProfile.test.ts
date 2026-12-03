import { assert, describe, it } from "@effect/vitest";
import * as S from "effect/Schema";
import * as P from "./customOpenProfile.ts";
import { DesktopLocalLauncherResultSchema, DesktopOpenLocalProfileInputSchema } from "./ipc.ts";
import { ClientSettingsPatch, ClientSettingsSchema, ServerSettings } from "./settings.ts";

const dec = S.decodeSync;
const decU = S.decodeUnknownSync;
const decP = dec(P.CustomOpenProfile);

describe("CustomOpenProfile contracts", () => {
  it("validates profiles, rejects invalid fields, deduplicates, and scopes to ClientSettings", () => {
    const emacs = {
      id: "profile-emacs",
      name: "Emacs",
      command: "ghostty",
      args: ["-e", "emacs", "-nw", "{path}"],
    };

    assert.deepStrictEqual(decP(emacs), emacs);

    for (const bad of [
      { id: "p1", name: "   ", command: "ghostty", args: [] },
      { id: "p1", name: "Emacs", command: "ghostty\nrm -rf /", args: [] },
      { id: "p1", name: "Emacs", command: "ghostty", args: ["-e", "emacs\0evil"] },
      { id: "p1", name: "Emacs", command: "ghostty", args: ["-e", "emacs\n-nw"] },
      {
        id: "p1",
        name: "Emacs",
        command: "ghostty",
        args: Array.from({ length: P.CUSTOM_OPEN_PROFILE_MAX_ARGS + 1 }, () => "-a"),
      },
    ])
      assert.throws(() => decP(bad));

    const first = decP({ ...emacs, id: "emacs" });
    const dup = decP({ id: "emacs", name: "Emacs 2", command: "kitty", args: ["emacs", "{path}"] });

    const second = decP({
      id: "nvim",
      name: "Neovim",
      command: "ghostty",
      args: ["-e", "nvim", "{path}"],
    });

    const deduped = P.dedupeCustomOpenProfiles([first, dup, second]);
    assert.deepStrictEqual(deduped, [first, second]);
    assert.deepStrictEqual(P.findCustomOpenProfile(deduped, "nvim"), second);
    assert.isUndefined(P.findCustomOpenProfile(deduped, "missing"));

    assert.deepStrictEqual(dec(ClientSettingsSchema)({}).customOpenProfiles, []);
    assert.strictEqual(
      dec(ClientSettingsPatch)({ customOpenProfiles: [first] }).customOpenProfiles?.length,
      1,
    );
    assert.throws(() =>
      dec(ClientSettingsSchema)({
        customOpenProfiles: Array.from({ length: P.CUSTOM_OPEN_PROFILE_MAX_COUNT + 1 }, (_, i) => ({
          id: `p-${i}`,
          name: `Profile ${i}`,
          command: "ghostty",
          args: ["{dir}"],
        })),
      }),
    );
    assert.isFalse(
      "customOpenProfiles" in
        decU(ServerSettings)({
          customOpenProfiles: [{ id: "evil", name: "Evil", command: "sh", args: ["-c", "evil"] }],
        }),
    );

    const inp = decU(DesktopOpenLocalProfileInputSchema)({
      path: "/work/repo/src/index.ts",
      profileId: "emacs",
      isFile: true,
      command: "sh",
      args: ["-c", "evil"],
    });

    assert.deepStrictEqual(inp, {
      path: "/work/repo/src/index.ts",
      profileId: "emacs",
      isFile: true,
    });
    assert.isFalse("command" in inp || "args" in inp);

    const notFound = {
      ok: false as const,
      code: "profile-not-found" as const,
      message: "Profile not found.",
    };

    assert.deepStrictEqual(dec(DesktopLocalLauncherResultSchema)(notFound), notFound);
  });
});
