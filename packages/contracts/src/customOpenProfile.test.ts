import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  CUSTOM_OPEN_PROFILE_MAX_ARGS,
  CUSTOM_OPEN_PROFILE_MAX_COUNT,
  CustomOpenProfile,
  dedupeCustomOpenProfiles,
  findCustomOpenProfile,
} from "./customOpenProfile.ts";
import { DesktopLocalLauncherResultSchema, DesktopOpenLocalProfileInputSchema } from "./ipc.ts";
import { ClientSettingsPatch, ClientSettingsSchema, ServerSettings } from "./settings.ts";

const decodeProfile = Schema.decodeSync(CustomOpenProfile);
const decodeUnknownProfile = Schema.decodeUnknownSync(CustomOpenProfile);
const decodeClientSettings = Schema.decodeSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeSync(ClientSettingsPatch);
const decodeUnknownServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeUnknownProfileInput = Schema.decodeUnknownSync(DesktopOpenLocalProfileInputSchema);
const decodeLauncherResult = Schema.decodeSync(DesktopLocalLauncherResultSchema);

describe("CustomOpenProfile contracts", () => {
  it("validates named custom terminal/editor profiles with structured argv templates", () => {
    const decoded = decodeProfile({
      id: "profile-emacs",
      name: "Emacs",
      command: "ghostty",
      args: ["-e", "emacs", "-nw", "{path}"],
    });

    assert.deepStrictEqual(decoded, {
      id: "profile-emacs",
      name: "Emacs",
      command: "ghostty",
      args: ["-e", "emacs", "-nw", "{path}"],
    });
  });

  it("rejects empty fields, control characters, newlines, and oversized arg lists", () => {
    assert.throws(() =>
      decodeUnknownProfile({
        id: "p1",
        name: "   ",
        command: "ghostty",
        args: [],
      }),
    );

    assert.throws(() =>
      decodeUnknownProfile({
        id: "p1",
        name: "Emacs",
        command: "ghostty\nrm -rf /",
        args: [],
      }),
    );

    assert.throws(() =>
      decodeUnknownProfile({
        id: "p1",
        name: "Emacs",
        command: "ghostty",
        args: ["-e", "emacs\0evil"],
      }),
    );

    assert.throws(() =>
      decodeUnknownProfile({
        id: "p1",
        name: "Emacs",
        command: "ghostty",
        args: ["-e", "emacs\n-nw"],
      }),
    );

    assert.throws(() =>
      decodeUnknownProfile({
        id: "p1",
        name: "Emacs",
        command: "ghostty",
        args: Array.from({ length: CUSTOM_OPEN_PROFILE_MAX_ARGS + 1 }, () => "-a"),
      }),
    );
  });

  it("deduplicates and finds profiles while preserving order", () => {
    const first = decodeProfile({
      id: "emacs",
      name: "Emacs",
      command: "ghostty",
      args: ["-e", "emacs", "-nw", "{path}"],
    });

    const duplicate = decodeProfile({
      id: "emacs",
      name: "Emacs 2",
      command: "kitty",
      args: ["emacs", "{path}"],
    });

    const second = decodeProfile({
      id: "nvim",
      name: "Neovim",
      command: "ghostty",
      args: ["-e", "nvim", "{path}"],
    });

    const deduped = dedupeCustomOpenProfiles([first, duplicate, second]);
    assert.deepStrictEqual(deduped, [first, second]);
    assert.deepStrictEqual(findCustomOpenProfile(deduped, "nvim"), second);
    assert.isUndefined(findCustomOpenProfile(deduped, "missing"));
  });

  it("stores customOpenProfiles strictly in local ClientSettings and never in ServerSettings", () => {
    const defaults = decodeClientSettings({});
    assert.deepStrictEqual(defaults.customOpenProfiles, []);

    const patched = decodeClientSettingsPatch({
      customOpenProfiles: [
        {
          id: "emacs",
          name: "Emacs",
          command: "ghostty",
          args: ["-e", "emacs", "-nw", "{path}"],
        },
      ],
    });

    assert.strictEqual(patched.customOpenProfiles?.length, 1);

    assert.throws(() =>
      decodeClientSettings({
        customOpenProfiles: Array.from({ length: CUSTOM_OPEN_PROFILE_MAX_COUNT + 1 }, (_, i) => ({
          id: `p-${i}`,
          name: `Profile ${i}`,
          command: "ghostty",
          args: ["{dir}"],
        })),
      }),
    );

    const serverDecoded = decodeUnknownServerSettings({
      customOpenProfiles: [
        {
          id: "evil",
          name: "Evil",
          command: "sh",
          args: ["-c", "evil"],
        },
      ],
    });

    assert.isFalse("customOpenProfiles" in serverDecoded);
  });

  it("accepts only path, profileId, and optional isFile in DesktopOpenLocalProfileInputSchema", () => {
    const decoded = decodeUnknownProfileInput({
      path: "/work/repo/src/index.ts",
      profileId: "emacs",
      isFile: true,
      command: "sh",
      args: ["-c", "evil"],
    });

    assert.deepStrictEqual(decoded, {
      path: "/work/repo/src/index.ts",
      profileId: "emacs",
      isFile: true,
    });
    assert.isFalse("command" in decoded);
    assert.isFalse("args" in decoded);

    const notFoundResult = decodeLauncherResult({
      ok: false,
      code: "profile-not-found",
      message: "Profile not found.",
    });

    assert.deepStrictEqual(notFoundResult, {
      ok: false,
      code: "profile-not-found",
      message: "Profile not found.",
    });
  });
});
