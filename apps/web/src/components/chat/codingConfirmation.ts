import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProjectId,
  type ProjectSettingsOverrides,
  type RuntimeMode,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";

export interface CodingConfirmationProject {
  readonly projectId: ProjectId;
  readonly title: string;
  /** The level the thread will start with, already narrowed for the provider and the managed ceiling. */
  readonly runtimeMode: RuntimeMode;
}

export type CodingConfirmationAnswer = "start" | "chat" | "cancel";

export interface CodingConfirmationRequest {
  readonly id: number;
  readonly projects: ReadonlyArray<CodingConfirmationProject>;
}

type ProjectOverridesPatch = NonNullable<ServerSettingsPatch["projectSettingsOverrides"]>;

/** The held request per route, so the card and the held send survive leaving and re-entering the draft. */
export const codingConfirmationRequestAtom = Atom.family((_routeKey: string) =>
  Atom.make<CodingConfirmationRequest | null>(null).pipe(Atom.keepAlive),
);

const pending = new Map<
  string,
  {
    readonly id: number;
    readonly environmentId: EnvironmentId;
    readonly projects: ReadonlyArray<CodingConfirmationProject>;
    readonly resolve: (answer: CodingConfirmationAnswer) => void;
  }
>();

let nextRequestId = 0;

export function unconfirmedProjectIds(
  settings: Pick<ServerSettings, "projectSettingsOverrides"> | null,
  projectIds: ReadonlyArray<ProjectId>,
): ReadonlyArray<ProjectId> {
  return projectIds.filter(
    (projectId) => settings?.projectSettingsOverrides[projectId]?.codingConfirmed !== true,
  );
}

/** Whole-entry replacement drops keys it omits, so each entry carries what is stored. */
export function buildCodingConfirmedPatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: ReadonlyArray<ProjectId>,
): ProjectOverridesPatch {
  return Object.fromEntries(
    projectIds.map((projectId) => [
      projectId,
      { ...settings.projectSettingsOverrides[projectId], codingConfirmed: true },
    ]),
  );
}

/** The entry without the confirmation, or null when nothing else is stored. */
export function withoutCodingConfirmed(
  entry: ProjectSettingsOverrides | undefined,
): ProjectSettingsOverrides | null {
  if (entry === undefined) return null;
  const { codingConfirmed: _confirmed, ...rest } = entry;

  return Object.keys(rest).length === 0 ? null : rest;
}

/** Only the projects that hold a confirmation, so a reset never rewrites an entry it does not change. */
export function buildCodingConfirmationResetPatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: ReadonlyArray<ProjectId>,
): ProjectOverridesPatch {
  return Object.fromEntries(
    projectIds.flatMap((projectId) =>
      settings.projectSettingsOverrides[projectId]?.codingConfirmed === undefined
        ? []
        : [[projectId, withoutCodingConfirmed(settings.projectSettingsOverrides[projectId])]],
    ),
  );
}

function readSettings(environmentId: EnvironmentId) {
  return appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
}

function saveConfirmation(environmentId: EnvironmentId, projectIds: ReadonlyArray<ProjectId>) {
  const settings = readSettings(environmentId);

  // Without the scope the card asks again next time on this connection.
  if (settings === null || !readEnvironmentScope(environmentId, AuthSettingsWriteScope)) return;

  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId,
      input: {
        patch: { projectSettingsOverrides: buildCodingConfirmedPatch(settings, projectIds) },
      },
    },
    { label: "coding confirmation save" },
  );
}

/**
 * Resolves "start" at once when every project is confirmed, else holds one request per route.
 * Start saves the confirmation without the answer waiting on the write; a newer request on the
 * same route answers the older one "cancel".
 */
export function ensureCodingConfirmed(input: {
  readonly environmentId: EnvironmentId;
  readonly routeKey: string;
  readonly projects: ReadonlyArray<CodingConfirmationProject>;
}): Promise<CodingConfirmationAnswer> {
  const unconfirmed = new Set(
    unconfirmedProjectIds(
      readSettings(input.environmentId),
      input.projects.map((project) => project.projectId),
    ),
  );

  const projects = input.projects.filter((project) => unconfirmed.has(project.projectId));

  const older = pending.get(input.routeKey);

  if (older !== undefined) {
    pending.delete(input.routeKey);
    older.resolve("cancel");
  }

  if (projects.length === 0) {
    appAtomRegistry.set(codingConfirmationRequestAtom(input.routeKey), null);

    return Promise.resolve("start");
  }

  return new Promise((resolve) => {
    const id = (nextRequestId += 1);
    pending.set(input.routeKey, { id, environmentId: input.environmentId, projects, resolve });
    appAtomRegistry.set(codingConfirmationRequestAtom(input.routeKey), { id, projects });
  });
}

/** Answers the request the card shows; a stale card cannot answer a newer request. */
export function answerCodingConfirmation(
  routeKey: string,
  requestId: number,
  answer: Exclude<CodingConfirmationAnswer, "cancel">,
): void {
  const request = pending.get(routeKey);

  if (request?.id !== requestId) return;
  pending.delete(routeKey);
  appAtomRegistry.set(codingConfirmationRequestAtom(routeKey), null);

  if (answer === "start") {
    saveConfirmation(
      request.environmentId,
      request.projects.map((project) => project.projectId),
    );
  }

  request.resolve(answer);
}
