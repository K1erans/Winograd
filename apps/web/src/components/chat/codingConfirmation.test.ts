import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { type Atom, type AtomRegistry } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface WriteInput {
  readonly environmentId: EnvironmentId;
  readonly input: unknown;
}

const mocks = vi.hoisted(() => {
  const writes: WriteInput[] = [];
  // SAFETY: the null starts the slot empty; a test sets a listener before it awaits a write.
  const onWrite = { current: null as ((input: WriteInput) => void) | null };

  return { hasScope: true, writes, onWrite };
});

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  readEnvironmentScope: () => mocks.hasScope,
}));

vi.mock(import("../../state/server"), async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const { Effect } = await import("effect");
  const original = await importOriginal();

  // SAFETY: the module under test reads the settings atom and runs the update command; nothing else.
  const serverEnvironment = {
    settingsValueAtom: Atom.family((_environmentId: EnvironmentId) =>
      Atom.make<ServerSettings | null>(null),
    ),
    updateSettings: {
      label: "test-update-settings",
      run: (_registry: AtomRegistry.AtomRegistry, input: WriteInput) =>
        Effect.sync(() => {
          mocks.writes.push(input);
          mocks.onWrite.current?.(input);
        }),
    },
  } as never;

  return { ...original, serverEnvironment };
});

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import {
  answerCodingConfirmation,
  buildCodingConfirmationResetPatch,
  buildCodingConfirmedPatch,
  codingConfirmationRequestAtom,
  ensureCodingConfirmed,
  unconfirmedProjectIds,
  withoutCodingConfirmed,
} from "./codingConfirmation";

const ENV = EnvironmentId.make("environment-coding");
const A = ProjectId.make("project-a");
const B = ProjectId.make("project-b");

function settingsWith(
  overrides: ServerSettings["projectSettingsOverrides"],
): Pick<ServerSettings, "projectSettingsOverrides"> {
  return { projectSettingsOverrides: overrides };
}

function storeSettings(overrides: ServerSettings["projectSettingsOverrides"]) {
  // SAFETY: the mocked family holds writable atoms.
  const atom = serverEnvironment.settingsValueAtom(ENV) as Atom.Writable<ServerSettings | null>;
  appAtomRegistry.set(atom, { ...DEFAULT_SERVER_SETTINGS, projectSettingsOverrides: overrides });
}

const project = (projectId: ProjectId, title: string) =>
  ({ projectId, title, runtimeMode: "approval-required" }) as const;

function nextWrite() {
  return new Promise<WriteInput>((resolve) => {
    mocks.onWrite.current = resolve;
  });
}

function currentRequest(routeKey: string) {
  return appAtomRegistry.get(codingConfirmationRequestAtom(routeKey));
}

beforeEach(() => {
  mocks.hasScope = true;
  mocks.writes.length = 0;
  mocks.onWrite.current = null;
  storeSettings({});
});

describe("unconfirmedProjectIds", () => {
  it("keeps projects whose entry does not hold true", () => {
    const settings = settingsWith({
      [A]: { codingConfirmed: true },
      [B]: { codingConfirmed: false },
    });

    expect(unconfirmedProjectIds(settings, [A, B])).toEqual([B]);
    expect(unconfirmedProjectIds(settings, [A])).toEqual([]);
    expect(unconfirmedProjectIds(null, [A])).toEqual([A]);
    expect(unconfirmedProjectIds(settingsWith({}), [A, B])).toEqual([A, B]);
  });
});

describe("patch builders", () => {
  it("confirming keeps the rest of the stored entry", () => {
    const settings = settingsWith({ [A]: { projectInstructions: "be brief" } });

    expect(buildCodingConfirmedPatch(settings, [A, B])).toEqual({
      [A]: { projectInstructions: "be brief", codingConfirmed: true },
      [B]: { codingConfirmed: true },
    });
  });

  it("resetting removes the key and leaves an emptied entry as null", () => {
    expect(withoutCodingConfirmed(undefined)).toBeNull();
    expect(withoutCodingConfirmed({ codingConfirmed: true })).toBeNull();
    expect(withoutCodingConfirmed({ codingConfirmed: true, projectInstructions: "x" })).toEqual({
      projectInstructions: "x",
    });
  });

  it("resetting touches only projects that hold a confirmation", () => {
    const settings = settingsWith({
      [A]: { codingConfirmed: true, projectInstructions: "x" },
      [B]: { projectInstructions: "y" },
    });

    expect(buildCodingConfirmationResetPatch(settings, [A, B])).toEqual({
      [A]: { projectInstructions: "x" },
    });
  });
});

describe("ensureCodingConfirmed", () => {
  it("starts at once when every project is confirmed", async () => {
    storeSettings({ [A]: { codingConfirmed: true } });

    await expect(
      ensureCodingConfirmed({
        environmentId: ENV,
        routeKey: "route-confirmed",
        projects: [project(A, "A")],
      }),
    ).resolves.toBe("start");
    expect(currentRequest("route-confirmed")).toBeNull();
  });

  it("names only the unconfirmed projects and saves them on Start without waiting for the write", async () => {
    storeSettings({ [A]: { codingConfirmed: true, projectInstructions: "x" } });
    const routeKey = "route-start";

    const answer = ensureCodingConfirmed({
      environmentId: ENV,
      routeKey,
      projects: [project(A, "A"), project(B, "B")],
    });

    const request = currentRequest(routeKey);
    expect(request?.projects.map((entry) => entry.projectId)).toEqual([B]);

    const written = nextWrite();
    answerCodingConfirmation(routeKey, request!.id, "start");

    await expect(answer).resolves.toBe("start");
    expect(currentRequest(routeKey)).toBeNull();
    expect(await written).toEqual({
      environmentId: ENV,
      input: { patch: { projectSettingsOverrides: { [B]: { codingConfirmed: true } } } },
    });
  });

  it("confirms nothing for Keep as chat", async () => {
    const routeKey = "route-chat";

    const answer = ensureCodingConfirmed({
      environmentId: ENV,
      routeKey,
      projects: [project(A, "A")],
    });

    answerCodingConfirmation(routeKey, currentRequest(routeKey)!.id, "chat");
    await expect(answer).resolves.toBe("chat");

    expect(mocks.writes).toEqual([]);
  });

  it("skips the write without permission to change settings", async () => {
    mocks.hasScope = false;
    const routeKey = "route-no-scope";

    const answer = ensureCodingConfirmed({
      environmentId: ENV,
      routeKey,
      projects: [project(A, "A")],
    });

    answerCodingConfirmation(routeKey, currentRequest(routeKey)!.id, "start");

    await expect(answer).resolves.toBe("start");
    expect(mocks.writes).toEqual([]);
  });

  it("answers an older request on the same route cancel and ignores its stale card", async () => {
    const routeKey = "route-supersede";

    const older = ensureCodingConfirmed({
      environmentId: ENV,
      routeKey,
      projects: [project(A, "A")],
    });

    const olderId = currentRequest(routeKey)!.id;

    const newer = ensureCodingConfirmed({
      environmentId: ENV,
      routeKey,
      projects: [project(B, "B")],
    });

    await expect(older).resolves.toBe("cancel");
    expect(currentRequest(routeKey)?.projects.map((entry) => entry.projectId)).toEqual([B]);

    answerCodingConfirmation(routeKey, olderId, "start");
    expect(currentRequest(routeKey)).not.toBeNull();

    answerCodingConfirmation(routeKey, currentRequest(routeKey)!.id, "chat");
    await expect(newer).resolves.toBe("chat");
  });

  it("keeps routes apart and lets a newer confirmed request cancel the held one", async () => {
    const held = ensureCodingConfirmed({
      environmentId: ENV,
      routeKey: "route-one",
      projects: [project(A, "A")],
    });

    const other = ensureCodingConfirmed({
      environmentId: ENV,
      routeKey: "route-two",
      projects: [project(A, "A")],
    });

    expect(currentRequest("route-one")).not.toBeNull();
    expect(currentRequest("route-two")).not.toBeNull();

    storeSettings({ [A]: { codingConfirmed: true } });

    await expect(
      ensureCodingConfirmed({
        environmentId: ENV,
        routeKey: "route-one",
        projects: [project(A, "A")],
      }),
    ).resolves.toBe("start");
    await expect(held).resolves.toBe("cancel");
    expect(currentRequest("route-one")).toBeNull();

    answerCodingConfirmation("route-two", currentRequest("route-two")!.id, "chat");
    await expect(other).resolves.toBe("chat");
  });
});
