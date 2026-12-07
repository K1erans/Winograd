import { type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProjectRoutingSettings } from "./ProjectRoutingSettings";

const state = vi.hoisted(() => ({ lookbackDays: 30, update: vi.fn() }));

// SAFETY: the section reads only `projectRouting` and the scope's target.
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({ target: null })) as never,
}));

// SAFETY: the stand-in applies the section's selector to the one setting it reads.
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (<Selected,>(
    select: (all: {
      projectRouting: { enabled: boolean; apiKey: string; lookbackDays: number };
    }) => Selected,
  ) =>
    select({
      projectRouting: { enabled: true, apiKey: "", lookbackDays: state.lookbackDays },
    })) as never,
  useScopedSettingsMixed: () => false,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: (() => state.update) as never,
}));

// SAFETY: these stand-ins render the props the section passes to the layout components.
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsSection: (({ children }: { children: ReactNode }) => (
    <section>{children}</section>
  )) as never,
  SettingsRow: (({
    title,
    resetAction,
    control,
  }: {
    title: ReactNode;
    resetAction?: ReactNode;
    control?: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {resetAction}
      {control}
    </div>
  )) as never,
  SettingResetButton: (({ ariaLabel, onClick }: { ariaLabel: string; onClick: () => void }) => (
    <button type="button" aria-label={ariaLabel} onClick={onClick}>
      Reset
    </button>
  )) as never,
}));

async function setup(lookbackDays: number) {
  state.lookbackDays = lookbackDays;
  state.update.mockReset();

  return render(<ProjectRoutingSettings />);
}

describe("Organize lookback setting", () => {
  it("shows the saved days", async () => {
    await using screen = await setup(45);

    await expect.element(screen.getByText("Organize looks back")).toBeVisible();
    await expect
      .element(screen.getByRole("spinbutton", { name: "Days Organize looks back" }))
      .toHaveValue(45);
  });

  it("saves a valid number of days on Enter", async () => {
    await using screen = await setup(30);
    const input = screen.getByRole("spinbutton", { name: "Days Organize looks back" });

    await input.fill("90");
    await userEvent.keyboard("{Enter}");

    expect(state.update).toHaveBeenCalledExactlyOnceWith(
      { projectRouting: { lookbackDays: 90 } },
      expect.anything(),
    );
  });

  it("puts the saved days back on blur instead of saving a day count out of range", async () => {
    await using screen = await setup(30);
    const input = screen.getByRole("spinbutton", { name: "Days Organize looks back" });

    await input.fill("366");
    await input.element().blur();

    expect(state.update).not.toHaveBeenCalled();
    await expect.element(input).toHaveValue(30);
  });

  it("puts the saved days back on Escape without saving", async () => {
    await using screen = await setup(30);
    const input = screen.getByRole("spinbutton", { name: "Days Organize looks back" });

    await input.fill("90");
    await userEvent.keyboard("{Escape}");
    await input.element().blur();

    expect(state.update).not.toHaveBeenCalled();
    await expect.element(input).toHaveValue(30);
  });

  it("offers a reset only when the days differ from 30, and restores 30", async () => {
    {
      await using screen = await setup(30);

      await expect
        .element(screen.getByRole("button", { name: "Reset Organize lookback to default" }))
        .not.toBeInTheDocument();
    }

    await using screen = await setup(90);
    await screen.getByRole("button", { name: "Reset Organize lookback to default" }).click();

    expect(state.update).toHaveBeenCalledExactlyOnceWith({ projectRouting: { lookbackDays: 30 } });
  });
});
