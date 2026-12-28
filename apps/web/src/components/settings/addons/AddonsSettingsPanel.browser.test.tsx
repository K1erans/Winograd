import {
  AddonId,
  EnvironmentId,
  type AddonCatalogEntry,
  type AddonSnapshot,
} from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "../../../index.css";
import { render } from "../../../../test/render";

interface PanelState {
  snapshot: AddonSnapshot | null;
  canManage: boolean;
}

const mocks = vi.hoisted(() => ({
  state: ((): PanelState => ({ snapshot: null, canManage: true }))(),
  setSettings: vi.fn(),
}));

vi.mock(import("../../../addons/hooks"), async (original) => ({
  ...(await original()),
  useAddonSnapshot: () => mocks.state.snapshot,
  useCanManageAddons: () => mocks.state.canManage,
  useCanEditAddonSettings: () => true,
  useSetAddonSettings: () => mocks.setSettings,
}));

vi.mock(import("../SettingsScopeContext"), async (original) => ({
  ...(await original()),
  // SAFETY: the panel reads only the environment's id from the scope.
  useSettingsScope: () =>
    ({ environment: { environmentId: EnvironmentId.make("env-1") } }) as never,
}));

import { AddonsSettingsPanel } from "./AddonsSettingsPanel";

const NOTHING = {
  settings: 0,
  ops: 0,
  mcpTools: 0,
  rows: 0,
  views: 0,
  commands: 0,
  desktopMenu: 0,
  schedules: 0,
  hooks: [],
  providers: 0,
  css: false,
} satisfies AddonCatalogEntry["contributes"];

const snapshot = (overrides: Partial<AddonSnapshot>): AddonSnapshot => ({
  availability: "on",
  addons: [],
  styles: [],
  settings: [],
  rows: [],
  views: [],
  commands: [],
  desktopMenu: [],
  ...overrides,
});

const compact: AddonCatalogEntry = {
  id: AddonId.make("compact-workspace"),
  name: "Compact Workspace",
  file: "compact-workspace.ts",
  state: { status: "active" },
  enabled: true,
  contributes: { ...NOTHING, settings: 2, css: true },
  settingsPage: "form",
};

const broken: AddonCatalogEntry = {
  id: AddonId.make("deploy-watcher"),
  name: "Deploy Watcher",
  file: "deploy-watcher.ts",
  state: {
    status: "error",
    phase: "parse",
    message: "Unexpected token",
    line: 12,
    activeVersion: "abc",
  },
  enabled: true,
  contributes: { ...NOTHING, ops: 2, mcpTools: 1 },
  settingsPage: "form",
};

async function renderPanel(value: AddonSnapshot | null, canManage = true) {
  await page.viewport(1280, 900);
  mocks.state.snapshot = value;
  mocks.state.canManage = canManage;
  mocks.setSettings.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { ok: true, id: compact.id, state: { status: "active" } },
  });

  return render(<AddonsSettingsPanel />);
}

it("sends the user to Labs when the switch is off", async () => {
  await using _screen = await renderPanel(snapshot({ availability: "off-by-setting" }));
  await expect.element(page.getByText("Turn on Add-ons in Labs")).toBeVisible();
  await expect.element(page.getByRole("link", { name: "Open Labs" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Add add-on" })).not.toBeInTheDocument();
});

it("explains the kill switch", async () => {
  await using _screen = await renderPanel(snapshot({ availability: "off-by-flag" }));
  await expect.element(page.getByText("Add-ons are turned off for this server")).toBeVisible();
  await expect.element(page.getByText("--no-addons")).toBeVisible();
});

it("lists state, the error line, and the last good version", async () => {
  await using _screen = await renderPanel(snapshot({ addons: [compact, broken] }));
  await expect.element(page.getByText("Compact Workspace")).toBeVisible();
  await expect.element(page.getByText("Line 12: Unexpected token")).toBeVisible();
  await expect.element(page.getByText("Still running the last good version.")).toBeVisible();
  await expect.element(page.getByText("2 ops · 1 MCP tool")).toBeVisible();
});

it("saves one setting at a time from the native form", async () => {
  await using _screen = await renderPanel(
    snapshot({
      addons: [compact],
      settings: [
        {
          addonId: compact.id,
          values: [
            {
              key: "radius",
              field: { kind: "number", label: "Corner radius (px)", min: 0, max: 20 },
              value: 6,
            },
            {
              key: "token",
              field: { kind: "secret", label: "Token" },
              value: null,
              isSet: true,
            },
          ],
        },
      ],
    }),
  );

  await userEvent.click(page.getByRole("button", { name: "Settings" }));
  await expect.element(page.getByText("Set", { exact: true })).toBeVisible();

  const radius = page.getByRole("textbox", { name: "Corner radius (px)" });
  await userEvent.fill(radius, "8");
  await userEvent.tab();

  await vi.waitFor(() =>
    expect(mocks.setSettings).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: { id: "compact-workspace", values: { radius: 8 } },
    }),
  );

  await userEvent.fill(page.getByLabelText("Token"), "s3cret");
  await userEvent.click(page.getByRole("button", { name: "Replace" }));

  await vi.waitFor(() =>
    expect(mocks.setSettings).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: { id: "compact-workspace", values: {}, secrets: { token: "s3cret" } },
    }),
  );
});

it("turns install and the switch off for a connection that cannot manage add-ons", async () => {
  await using _screen = await renderPanel(snapshot({ addons: [compact] }), false);
  await expect.element(page.getByRole("button", { name: "Add add-on" })).toBeInTheDocument();
  expect(
    page.getByRole("button", { name: "Add add-on" }).element().closest("[inert]"),
  ).not.toBeNull();
  expect(page.getByRole("switch").element().closest("[inert]")).not.toBeNull();
});
