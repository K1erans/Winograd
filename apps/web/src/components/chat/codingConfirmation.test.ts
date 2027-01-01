import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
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
  buildCodingConfirmationResetPatch,
  buildCodingConfirmedPatch,
  saveCodingConfirmation,
  unconfirmedProjectIds,
  withCodingConfirmation,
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

function nextWrite() {
  return new Promise<WriteInput>((resolve) => {
    mocks.onWrite.current = resolve;
  });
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

describe("withCodingConfirmation", () => {
  const target = (projectId: ProjectId) => ({ projectId, route: { kind: "picked" } }) as const;

  it("holds a target whose project is unconfirmed, carrying its route", () => {
    expect(withCodingConfirmation(settingsWith({}), target(A))).toEqual({
      ...target(A),
      codingConfirmation: { route: { kind: "picked" } },
    });
    expect(withCodingConfirmation(null, target(A))).toHaveProperty("codingConfirmation");
  });

  it("sends a confirmed project's target without a hold", () => {
    const settings = settingsWith({ [A]: { codingConfirmed: true } });

    expect(withCodingConfirmation(settings, target(A))).toEqual(target(A));
    expect(withCodingConfirmation(settings, target(A))).not.toHaveProperty("codingConfirmation");
  });

  it("decides each target by its own project", () => {
    const settings = settingsWith({ [A]: { codingConfirmed: true } });

    expect(withCodingConfirmation(settings, target(B))).toHaveProperty("codingConfirmation");
  });
});

describe("saveCodingConfirmation", () => {
  it("saves the project's confirmation and keeps the rest of its entry", async () => {
    storeSettings({ [A]: { projectInstructions: "x" } });
    const written = nextWrite();

    saveCodingConfirmation(ENV, A);

    expect(await written).toEqual({
      environmentId: ENV,
      input: {
        patch: {
          projectSettingsOverrides: { [A]: { projectInstructions: "x", codingConfirmed: true } },
        },
      },
    });
  });

  it("skips the write without permission to change settings", () => {
    mocks.hasScope = false;

    saveCodingConfirmation(ENV, A);

    expect(mocks.writes).toEqual([]);
  });
});
