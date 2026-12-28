import { AddonId, EnvironmentId, type AddonChangeResult } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "../../../index.css";
import { render } from "../../../../test/render";

const commands = vi.hoisted(() => ({ install: vi.fn(), update: vi.fn() }));

vi.mock(import("../../../addons/hooks"), async (original) => ({
  ...(await original()),
  useInstallAddon: () => commands.install,
  useUpdateAddon: () => commands.update,
}));

import { Dialog, DialogPopup } from "../../ui/dialog";
import { AddonSourceForm } from "./AddonSourceForm";

const environmentId = EnvironmentId.make("environment-1");
const onClose = vi.fn();
const onInstalled = vi.fn();

const success = (value: AddonChangeResult) => ({ _tag: "Success", value });

async function renderForm(initialSource = "", addon: { id: AddonId; name: string } | null = null) {
  await page.viewport(1280, 900);
  commands.install.mockReset();
  commands.update.mockReset();
  onClose.mockReset();
  onInstalled.mockReset();

  return render(
    <Dialog open>
      <DialogPopup>
        <AddonSourceForm
          environmentId={environmentId}
          addon={addon}
          initialSource={initialSource}
          onClose={onClose}
          onInstalled={onInstalled}
        />
      </DialogPopup>
    </Dialog>,
  );
}

it("warns that an add-on runs with full access, and keeps Install off for an empty box", async () => {
  await using _screen = await renderForm();
  await expect
    .element(page.getByText("An add-on runs with full access to this machine"))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Install" })).toBeDisabled();
});

it("shows the host's message and line inline when the source is refused, and stays open", async () => {
  await using _screen = await renderForm();
  commands.install.mockResolvedValue(success({ ok: false, message: "Unexpected token", line: 3 }));

  await userEvent.fill(page.getByLabelText("Add-on source"), "export default {");
  await userEvent.click(page.getByRole("button", { name: "Install" }));

  await expect.element(page.getByText("Line 3: Unexpected token")).toBeVisible();
  expect(commands.install).toHaveBeenCalledWith({
    environmentId,
    input: { source: "export default {" },
  });
  expect(onClose).not.toHaveBeenCalled();
  expect(onInstalled).not.toHaveBeenCalled();
});

it("closes and reports the new id on success", async () => {
  await using _screen = await renderForm();

  commands.install.mockResolvedValue(
    success({ ok: true, id: AddonId.make("compact-workspace"), state: { status: "active" } }),
  );

  await userEvent.fill(page.getByLabelText("Add-on source"), "export default T3.addon({})");
  await userEvent.click(page.getByRole("button", { name: "Install" }));

  await vi.waitFor(() => expect(onInstalled).toHaveBeenCalledWith("compact-workspace"));
  expect(onClose).toHaveBeenCalledOnce();
});

it("saves an edit through update, with the id", async () => {
  await using _screen = await renderForm("old source", {
    id: AddonId.make("deploy-watcher"),
    name: "Deploy Watcher",
  });

  commands.update.mockResolvedValue(success({ ok: false, message: "It must export an add-on." }));

  await userEvent.click(page.getByRole("button", { name: "Save" }));

  await expect.element(page.getByText("It must export an add-on.")).toBeVisible();
  expect(commands.update).toHaveBeenCalledWith({
    environmentId,
    input: { id: "deploy-watcher", source: "old source" },
  });
  expect(commands.install).not.toHaveBeenCalled();
});
