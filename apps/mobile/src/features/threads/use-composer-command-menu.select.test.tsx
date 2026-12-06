import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { ProviderInstanceId, ServerConfig } from "@t3tools/contracts";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));

vi.mock("../../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
  useThreadSearch: () => undefined,
}));

vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: () => null,
}));

vi.mock("../../lib/uuid", () => ({ uuidv4: () => "context-id" }));

type ServerConfigStub = {
  settings: Pick<ServerConfig["settings"], "skillToggles" | "projectSettingsOverrides">;
};

// SAFETY: null until a test sets it; the mocked config atom only reads it after that.
const serverConfigStub = vi.hoisted(() => ({ value: null as ServerConfigStub | null }));

vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");

  return {
    serverEnvironment: {
      providersValueAtom: vi.fn(),
      refreshProviders: Symbol("refreshProviders"),
      configValueAtom: () => Atom.make(serverConfigStub.value),
    },
  };
});

import { useComposerCommandMenu } from "./use-composer-command-menu";

it("/model clears only its trigger and opens the model picker", async () => {
  // SAFETY: React reads this flag from the global scope; the test environment does not declare it.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const onChangeDraftMessage = vi.fn();
  const onOpenModelPicker = vi.fn();
  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;

  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "fix this /mod",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: null,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage,
      onOpenModelPicker,
    });

    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  const model = menu?.items.find((item) => item.id === "cmd:model");

  if (!model) throw new Error("Expected /model in the slash menu");
  await act(async () => menu?.onSelect(model));

  expect(onOpenModelPicker).toHaveBeenCalledOnce();
  expect(onChangeDraftMessage).toHaveBeenCalledWith("fix this ");
  act(() => root.unmount());
});

it("/ ranks a skill whose name matches exactly above skills that only mention it", async () => {
  // SAFETY: React reads this flag from the global scope; the test environment does not declare it.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  const skill = (name: string, description: string) => ({
    name,
    description,
    path: `/skills/${name}/SKILL.md`,
    enabled: true,
  });

  // SAFETY: the command menu only reads the provider's instance, slash commands and skills.
  const provider: NonNullable<
    Parameters<typeof useComposerCommandMenu>[0]["selectedProviderStatus"]
  > = {
    instanceId: "codex",
    driver: "codex",
    slashCommands: [],
    skills: [
      skill("lint", "Run lint before review"),
      skill("ship", "Open a pull request after review"),
      skill("review", "Review the current diff"),
    ],
  } as never;

  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;

  function Probe() {
    menu = useComposerCommandMenu({
      draftMessage: "/review",
      ownerKey: "draft",
      environmentId: null,
      projectCwd: null,
      selectedProviderStatus: provider,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage: vi.fn(),
      onOpenModelPicker: vi.fn(),
    });

    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));

  expect(menu?.items[0]?.id).toBe("skill:review");
  act(() => root.unmount());
});

it("/ leaves out skills turned off in Settings, and commands that share their name", async () => {
  // SAFETY: React reads this flag from the global scope; the test environment does not declare it.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  const skill = (name: string) => ({ name, path: `/skills/${name}/SKILL.md`, enabled: true });

  // SAFETY: the command menu only reads the provider's instance, slash commands and skills.
  const provider: NonNullable<
    Parameters<typeof useComposerCommandMenu>[0]["selectedProviderStatus"]
  > = {
    instanceId: "codex",
    driver: "codex",
    slashCommands: [{ name: "ship" }, { name: "deploy" }],
    skills: [skill("lint"), skill("ship")],
  } as never;

  // SAFETY: "codex" is this test's provider instance id; the fixture only needs the brand to match the instance the menu looks up.
  const codexInstanceId = "codex" as ProviderInstanceId;
  serverConfigStub.value = {
    settings: {
      skillToggles: { [codexInstanceId]: { ship: false } },
      projectSettingsOverrides: {},
    },
  };

  let menu: ReturnType<typeof useComposerCommandMenu> | undefined;

  function Probe() {
    // SAFETY: the mocked query hooks ignore the id, so a plain string stands in for EnvironmentId.
    menu = useComposerCommandMenu({
      draftMessage: "/",
      ownerKey: "draft",
      environmentId: "env-1" as never,
      projectCwd: null,
      selectedProviderStatus: provider,
      hasThread: true,
      hasCompactableConversation: false,
      onChangeDraftMessage: vi.fn(),
      onOpenModelPicker: vi.fn(),
    });

    return null;
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));

  const labels = menu?.items.map((item) => item.label) ?? [];
  expect(labels).toContain("skill:lint");
  expect(labels).toContain("/deploy");
  expect(labels).not.toContain("skill:ship");
  expect(labels).not.toContain("/ship");
  expect(menu?.skills.map((entry) => entry.name)).toEqual(["lint"]);
  serverConfigStub.value = null;
  act(() => root.unmount());
});
