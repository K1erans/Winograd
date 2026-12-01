import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
} from "../../hooks/useSettings";
import { CustomOpenProfilesSettings } from "./CustomOpenProfilesSettings";

async function resetProfiles() {
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch({
    customOpenProfiles: DEFAULT_CLIENT_SETTINGS.customOpenProfiles,
  });
}

describe("CustomOpenProfilesSettings", () => {
  it("adds via preset and form, edits, reorders up/down, and deletes profiles in local client settings", async () => {
    await resetProfiles();

    // Router is not read by this standalone settings section.
    await using screen = await render(<CustomOpenProfilesSettings />, { router: false });

    // Open add form and apply the Emacs preset.
    await userEvent.click(screen.getByRole("button", { name: "Add profile" }));
    await userEvent.click(screen.getByRole("button", { name: "Emacs" }));
    await userEvent.click(screen.getByRole("button", { name: "Save profile" }));

    await expect.element(screen.getByText("Emacs")).toBeVisible();
    await expect.element(screen.getByText("ghostty -e emacs -nw {path}")).toBeVisible();

    // Add a second custom profile manually.
    await userEvent.click(screen.getByRole("button", { name: "Add profile" }));
    await userEvent.fill(screen.getByLabelText("Profile name"), "Neovim");
    await userEvent.fill(screen.getByLabelText("Command"), "kitty");
    await userEvent.fill(screen.getByLabelText("Arguments"), "--directory\n{dir}\nnvim\n{path}");
    await userEvent.click(screen.getByRole("button", { name: "Save profile" }));

    await expect.element(screen.getByText("Neovim")).toBeVisible();
    await expect.element(screen.getByText("kitty --directory {dir} nvim {path}")).toBeVisible();

    expect(getClientSettings().customOpenProfiles.map((profile) => profile.name)).toEqual([
      "Emacs",
      "Neovim",
    ]);

    // Boundary reorder buttons reflect list position.
    await expect.element(screen.getByRole("button", { name: "Move Emacs up" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Move Neovim down" })).toBeDisabled();

    // Reorder Neovim above Emacs.
    await userEvent.click(screen.getByRole("button", { name: "Move Neovim up" }));
    expect(getClientSettings().customOpenProfiles.map((profile) => profile.name)).toEqual([
      "Neovim",
      "Emacs",
    ]);

    // Move Neovim back down.
    await userEvent.click(screen.getByRole("button", { name: "Move Neovim down" }));
    expect(getClientSettings().customOpenProfiles.map((profile) => profile.name)).toEqual([
      "Emacs",
      "Neovim",
    ]);

    // Edit Emacs profile.
    await userEvent.click(screen.getByRole("button", { name: "Edit Emacs" }));
    await userEvent.clear(screen.getByLabelText("Profile name"));
    await userEvent.fill(screen.getByLabelText("Profile name"), "Emacs Terminal");
    await userEvent.clear(screen.getByLabelText("Command"));
    await userEvent.fill(screen.getByLabelText("Command"), "wezterm");
    await userEvent.clear(screen.getByLabelText("Arguments"));
    await userEvent.fill(
      screen.getByLabelText("Arguments"),
      "start\n--cwd\n{dir}\nemacs\n-nw\n{path}",
    );
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await expect.element(screen.getByText("Emacs Terminal")).toBeVisible();
    await expect
      .element(screen.getByText("wezterm start --cwd {dir} emacs -nw {path}"))
      .toBeVisible();
    expect(getClientSettings().customOpenProfiles[0]).toMatchObject({
      name: "Emacs Terminal",
      command: "wezterm",
      args: ["start", "--cwd", "{dir}", "emacs", "-nw", "{path}"],
    });

    // Delete Emacs Terminal profile.
    await userEvent.click(screen.getByRole("button", { name: "Delete Emacs Terminal" }));
    await expect.element(screen.getByText("Emacs Terminal")).not.toBeInTheDocument();
    expect(getClientSettings().customOpenProfiles.map((profile) => profile.name)).toEqual([
      "Neovim",
    ]);

    await resetProfiles();
  });
});
