import { CUSTOM_OPEN_PROFILE_MAX_ARGS, CUSTOM_OPEN_PROFILE_MAX_COUNT } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  CUSTOM_OPEN_PROFILE_PRESETS,
  addCustomOpenProfile,
  deleteCustomOpenProfile,
  formatProfileArgsLines,
  formatProfileCommandPreview,
  moveCustomOpenProfile,
  parseProfileArgsLines,
  updateCustomOpenProfile,
  validateCustomOpenProfileDraft,
} from "./CustomOpenProfilesSettings.logic";

describe("CustomOpenProfilesSettings.logic", () => {
  it("parses and formats one-arg-per-line templates while preserving inner spaces", () => {
    const args = parseProfileArgsLines("-e\nemacs\n-nw\n--title=My Repo\n\n{path}\r\n");
    expect(args).toEqual(["-e", "emacs", "-nw", "--title=My Repo", "{path}"]);
    expect(formatProfileArgsLines(args)).toBe("-e\nemacs\n-nw\n--title=My Repo\n{path}");
    expect(
      formatProfileCommandPreview({
        command: "ghostty",
        args,
      }),
    ).toBe('ghostty -e emacs -nw "--title=My Repo" {path}');
  });

  it("validates drafts against CustomOpenProfile schema limits", () => {
    const valid = validateCustomOpenProfileDraft(
      {
        name: "  Emacs  ",
        command: "  ghostty  ",
        argsText: "-e\nemacs\n-nw\n{path}",
      },
      "profile-1",
    );

    expect(valid).toEqual({
      ok: true,
      profile: {
        id: "profile-1",
        name: "Emacs",
        command: "ghostty",
        args: ["-e", "emacs", "-nw", "{path}"],
      },
    });

    expect(
      validateCustomOpenProfileDraft({ name: "   ", command: "ghostty", argsText: "" }, "p1"),
    ).toEqual({ ok: false, error: "empty-name" });

    expect(
      validateCustomOpenProfileDraft({ name: "Emacs", command: "  ", argsText: "" }, "p1"),
    ).toEqual({ ok: false, error: "empty-command" });

    expect(
      validateCustomOpenProfileDraft(
        { name: "Emacs", command: "ghostty\u0000", argsText: "" },
        "p1",
      ),
    ).toEqual({ ok: false, error: "command-invalid" });

    expect(
      validateCustomOpenProfileDraft(
        {
          name: "Emacs",
          command: "ghostty",
          argsText: Array.from({ length: CUSTOM_OPEN_PROFILE_MAX_ARGS + 1 }, () => "-a").join("\n"),
        },
        "p1",
      ),
    ).toEqual({ ok: false, error: "too-many-args" });
  });

  it("adds, updates, reorders up/down, and deletes profiles immutably", () => {
    const emacs = {
      id: "emacs",
      name: "Emacs",
      command: "ghostty",
      args: ["-e", "emacs", "-nw", "{path}"],
    };

    const nvim = {
      id: "nvim",
      name: "Neovim",
      command: "ghostty",
      args: ["-e", "nvim", "{path}"],
    };

    const hx = {
      id: "hx",
      name: "Helix",
      command: "ghostty",
      args: ["-e", "hx", "{path}"],
    };

    let list = addCustomOpenProfile([], emacs);
    list = addCustomOpenProfile(list, nvim);
    list = addCustomOpenProfile(list, hx);
    expect(list.map((p) => p.id)).toEqual(["emacs", "nvim", "hx"]);

    // Boundary moves are no-ops.
    expect(moveCustomOpenProfile(list, "emacs", "up").map((p) => p.id)).toEqual([
      "emacs",
      "nvim",
      "hx",
    ]);
    expect(moveCustomOpenProfile(list, "hx", "down").map((p) => p.id)).toEqual([
      "emacs",
      "nvim",
      "hx",
    ]);

    // Move middle item up and first item down.
    list = moveCustomOpenProfile(list, "nvim", "up");
    expect(list.map((p) => p.id)).toEqual(["nvim", "emacs", "hx"]);

    list = moveCustomOpenProfile(list, "nvim", "down");
    expect(list.map((p) => p.id)).toEqual(["emacs", "nvim", "hx"]);

    // Update preserves order.
    list = updateCustomOpenProfile(list, { ...nvim, name: "Neovim (Kitty)", command: "kitty" });
    expect(list[1]).toEqual({ ...nvim, name: "Neovim (Kitty)", command: "kitty" });

    // Delete removes only target.
    list = deleteCustomOpenProfile(list, "emacs");
    expect(list.map((p) => p.id)).toEqual(["nvim", "hx"]);

    // Enforces max count.
    const full = Array.from({ length: CUSTOM_OPEN_PROFILE_MAX_COUNT }, (_, index) => ({
      id: `p-${index}`,
      name: `Profile ${index}`,
      command: "ghostty",
      args: ["{dir}"],
    }));

    expect(addCustomOpenProfile(full, emacs)).toHaveLength(CUSTOM_OPEN_PROFILE_MAX_COUNT);
  });

  it("provides Emacs, Neovim, Helix, and Custom shell starter presets", () => {
    expect(CUSTOM_OPEN_PROFILE_PRESETS.map((preset) => preset.name)).toEqual([
      "Emacs",
      "Neovim",
      "Helix",
      "Custom shell",
    ]);
    expect(CUSTOM_OPEN_PROFILE_PRESETS[0]).toEqual({
      name: "Emacs",
      command: "ghostty",
      args: ["-e", "emacs", "-nw", "{path}"],
    });
  });
});
