import { AddonId, EnvironmentId, ThreadId, type AddonRowResult } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  rows: new Array<AddonRowResult>(),
  canWrite: true,
}));

const effects = vi.hoisted(() => ({
  runAddonAction: vi.fn(async () => ({})),
  runAddonEffect: vi.fn(async () => {}),
}));

// SAFETY: each mock returns the fields of the real hook's or function's result that the row reads.
vi.mock(import("~/addons/hooks"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAddonThreadProjection: (() => ({ rows: state.rows })) as never,
  useAddonWriteAccess: (() => state.canWrite) as never,
}));

// SAFETY: the row awaits these and ignores what they resolve to.
vi.mock(import("~/addons/effects"), async (importOriginal) => ({
  ...(await importOriginal()),
  runAddonAction: effects.runAddonAction as never,
  runAddonEffect: effects.runAddonEffect as never,
}));

import { render } from "../../../test/render";
import { AddonThreadDetailsRow } from "./AddonThreadDetailsRow";
import { resolveAddonThreadDetailsItems } from "./threadDetailsItems";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const addonId = AddonId.make("deploy-watcher");

const [item] = resolveAddonThreadDetailsItems([{ addonId, rowId: "status", label: "Deploy" }]);

function show(row: AddonRowResult | undefined) {
  state.rows = row ? [row] : [];

  return render(
    <AddonThreadDetailsRow environmentId={environmentId} threadId={threadId} item={item!} />,
  );
}

const shown = (row: Partial<Extract<AddonRowResult, { status: "shown" }>["row"]>) =>
  ({
    addonId,
    rowId: "status",
    status: "shown",
    row: { value: "Live", tone: "success", actions: [], ...row },
  }) satisfies AddonRowResult;

it("calls the op with the action's index and runs a client effect with the thread", async () => {
  state.canWrite = true;
  effects.runAddonAction.mockClear();
  effects.runAddonEffect.mockClear();

  await using _screen = await show(
    shown({
      actions: [
        { kind: "op", label: "Recheck", access: "write" },
        { kind: "effect", label: "Copy id", effect: { kind: "copy", text: "t-1" } },
      ],
    }),
  );

  await page.getByRole("button", { name: "Copy id" }).click();
  expect(effects.runAddonEffect).toHaveBeenCalledWith(
    environmentId,
    addonId,
    { kind: "copy", text: "t-1" },
    { threadId },
  );

  await page.getByRole("button", { name: "Recheck" }).click();
  expect(effects.runAddonAction).toHaveBeenCalledWith(environmentId, addonId, {
    kind: "row",
    threadId,
    rowId: "status",
    actionIndex: 0,
  });
});

it("keeps a write action from running without write access, but not a read one", async () => {
  state.canWrite = false;
  effects.runAddonAction.mockClear();

  await using _screen = await show(
    shown({
      actions: [
        { kind: "op", label: "Redeploy", access: "write" },
        { kind: "op", label: "Peek", access: "read" },
      ],
    }),
  );

  const redeploy = page.getByRole("button", { name: "Redeploy" });
  await expect.element(redeploy).toHaveAttribute("aria-disabled", "true");
  await redeploy.click({ force: true });
  expect(effects.runAddonAction).not.toHaveBeenCalled();

  await page.getByRole("button", { name: "Peek" }).click();
  expect(effects.runAddonAction).toHaveBeenCalledTimes(1);
});

it("opens a web link and shows an unsafe one as plain text", async () => {
  effects.runAddonEffect.mockClear();

  {
    await using _screen = await show(shown({ value: "Build 7", link: "https://example.com/7" }));
    await page.getByRole("button", { name: "Build 7" }).click();
    expect(effects.runAddonEffect).toHaveBeenCalledWith(
      environmentId,
      addonId,
      { kind: "openExternal", url: "https://example.com/7" },
      { threadId },
    );
  }

  await using _screen = await show(shown({ value: "Build 8", link: "javascript:alert(1)" }));
  await expect.element(page.getByText("Build 8")).toBeVisible();
  expect(page.getByRole("button", { name: "Build 8" }).elements()).toHaveLength(0);
});

it("degrades a throwing row to its own message", async () => {
  await using _screen = await show({ addonId, rowId: "status", status: "error", message: "boom" });

  await expect.element(page.getByText("Couldn't render")).toBeVisible();
});

it.each([
  { name: "hidden", row: { addonId, rowId: "status", status: "hidden" } as const },
  { name: "missing", row: undefined },
])("renders nothing for a $name row", async ({ row }) => {
  await using screen = await show(row);

  expect(screen.container.textContent).toBe("");
});
