import {
  mapAtomCommandResult,
  type AtomCommandOptions,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  buildRemoteOpenUrl,
  dedupeCustomOpenProfiles,
  EditorId,
  EnvironmentAuthorizationError,
  type CustomOpenProfile,
  type CustomOpenProfileId,
  type DesktopLocalLauncherBridge,
  type DesktopLocalMirrorBridge,
  type DesktopLocalMirrorMaterializeFileInput,
  type DesktopLocalMirrorOpenWorkspaceInput,
  type DesktopOpenLocalPathInput,
  type DesktopOpenLocalProfileInput,
  type EnvironmentId,
  type LaunchEditorInput,
  type LocalMirrorSafetyValveSummary,
} from "@t3tools/contracts";
import { parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { relativePathWithinWorkspace } from "@t3tools/shared/localMirrorPath";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { useClientSettings } from "./hooks/useSettings";
import { m } from "./i18n/messages";
import { attachLocalMirrorLaunchProgress } from "./localMirrorLaunchProgress";
import {
  openRemoteEditorUrl,
  useDesktopLocalEditors,
  useRemoteCapableEditors,
  useRemoteOpenResolution,
  type RemoteOpenHost,
  type RemoteOpenResolution,
} from "./remoteOpen";
import {
  requestLocalMirrorSafetyValveDecision,
  type LocalMirrorSafetyValveDecision,
} from "./state/localMirrorSafetyValve";
import { readEnvironmentScope, useEnvironmentScope } from "./state/session";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";

export type OpenInDispatchTransport = "auto" | "local-mirror" | "remote-ssh" | "desktop-local";

export type OpenInDispatchUnavailableReason =
  | "no-environment"
  | "unresolved"
  | "unauthorized"
  | "no-route"
  | "server-upgrade-required"
  | "desktop-required";

export type OpenInDispatchMode =
  | { readonly kind: "local-exec" }
  | { readonly kind: "local-mirror" }
  | { readonly kind: "remote-ssh"; readonly host: RemoteOpenHost }
  | { readonly kind: "desktop-local" }
  | { readonly kind: "unavailable"; readonly reason: OpenInDispatchUnavailableReason };

export type OpenInDispatchSucceededMode = Exclude<OpenInDispatchMode["kind"], "unavailable">;

export interface ResolveOpenInDispatchModeInput {
  readonly environmentId: EnvironmentId | null;
  readonly remoteOpen: RemoteOpenResolution;
  readonly canOperateHost: boolean;
  readonly canReadRemoteFiles?: boolean;
  readonly isFileTarget?: boolean;
  readonly serverSupportsLocalMirror?: boolean;
  readonly hasDesktopLocalMirror?: boolean;
  readonly hasDesktopLocalLauncher?: boolean;
  readonly preferSshOpen?: boolean;
  readonly transport?: OpenInDispatchTransport;
}

export class OpenInEnvironmentRequiredError extends Schema.TaggedError<OpenInEnvironmentRequiredError>()(
  "OpenInEnvironmentRequiredError",
  {
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return m(
      msg("Cannot open {targetPath} because no environment is selected.", {
        targetPath: this.targetPath,
      }),
    );
  }
}

export class OpenInDispatchUnavailableError extends Schema.TaggedError<OpenInDispatchUnavailableError>()(
  "OpenInDispatchUnavailableError",
  {
    targetPath: Schema.String,
    reason: Schema.Literals([
      "unresolved",
      "no-route",
      "server-upgrade-required",
      "desktop-required",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unresolved":
        return m(
          msg("Cannot open {targetPath} before the environment connection is resolved.", {
            targetPath: this.targetPath,
          }),
        );
      case "server-upgrade-required":
        return m(msg("Update Winograd server on this environment to enable Open Locally."));
      case "desktop-required":
        return m(msg("Open Locally requires Winograd Desktop."));
      case "no-route":
        return m(
          msg("Cannot open {targetPath} because no open route is available.", {
            targetPath: this.targetPath,
          }),
        );
    }
  }
}

export class OpenInDispatchFailedError extends Schema.TaggedError<OpenInDispatchFailedError>()(
  "OpenInDispatchFailedError",
  {
    targetPath: Schema.String,
    editor: Schema.optional(EditorId),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    if (this.detail !== undefined && this.detail.length > 0) {
      return this.detail;
    }

    return this.editor === undefined
      ? m(msg("Failed to open {targetPath}.", { targetPath: this.targetPath }))
      : m(
          msg("Failed to open {targetPath} in {editor}.", {
            targetPath: this.targetPath,
            editor: this.editor,
          }),
        );
  }
}

export type OpenInDispatchError =
  | OpenInEnvironmentRequiredError
  | OpenInDispatchUnavailableError
  | OpenInDispatchFailedError
  | EnvironmentAuthorizationError;

export type OpenInDispatchRequest =
  | {
      readonly action: "open-editor";
      readonly targetPath: string;
      readonly editor: EditorId;
      readonly isFile?: boolean;
      readonly projectRoot?: string;
      readonly workspaceRoot?: string;
      readonly reveal?: boolean;
      readonly transport?: OpenInDispatchTransport;
    }
  | {
      readonly action: "open-profile";
      readonly targetPath: string;
      readonly profileId: CustomOpenProfileId;
      readonly isFile?: boolean;
      readonly projectRoot?: string;
      readonly workspaceRoot?: string;
      readonly transport?: "desktop-local" | "local-mirror";
    }
  | {
      readonly action: "open-terminal";
      readonly targetPath: string;
      readonly isFile?: boolean;
      readonly projectRoot?: string;
      readonly workspaceRoot?: string;
      readonly transport?: "desktop-local" | "local-mirror";
    }
  | {
      readonly action: "copy-local-path";
      readonly targetPath: string;
      readonly isFile?: boolean;
      readonly projectRoot?: string;
      readonly workspaceRoot?: string;
      readonly transport?: "desktop-local" | "local-mirror";
    };

export interface OpenInDispatchExecutor<ServerError = unknown> {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel?: string | null;
  readonly remoteOpen: RemoteOpenResolution;
  readonly checkHostScope: (environmentId: EnvironmentId) => boolean;
  readonly checkReadRemoteFilesScope?: (environmentId: EnvironmentId) => boolean;
  readonly serverSupportsLocalMirror?: boolean;
  readonly preferSshOpen?: boolean;
  readonly openInServerEditor: (payload: {
    readonly environmentId: EnvironmentId;
    readonly input: LaunchEditorInput;
  }) => Promise<AtomCommandResult<void, ServerError>>;
  readonly openRemoteUrl: (url: string) => Promise<boolean>;
  readonly desktopLocalLauncher?: DesktopLocalLauncherBridge;
  readonly desktopLocalMirror?: DesktopLocalMirrorBridge;
  readonly onSafetyValveExceeded?: (input: {
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string | null;
    readonly workspaceRoot: string;
    readonly safetyValve: LocalMirrorSafetyValveSummary;
    readonly excludedDirectories: readonly string[];
  }) => Promise<LocalMirrorSafetyValveDecision>;
}

const LOCAL_EXEC_MODE: OpenInDispatchMode = { kind: "local-exec" };
const LOCAL_MIRROR_MODE: OpenInDispatchMode = { kind: "local-mirror" };
const DESKTOP_LOCAL_MODE: OpenInDispatchMode = { kind: "desktop-local" };

export function resolveOpenInDispatchMode(
  input: ResolveOpenInDispatchModeInput,
): OpenInDispatchMode {
  const transport = input.transport ?? "auto";

  if (transport === "desktop-local") {
    return input.hasDesktopLocalLauncher === true
      ? DESKTOP_LOCAL_MODE
      : { kind: "unavailable", reason: "no-route" };
  }

  if (input.environmentId === null) {
    return { kind: "unavailable", reason: "no-environment" };
  }

  if (!input.remoteOpen.isResolved) {
    return { kind: "unavailable", reason: "unresolved" };
  }

  if (transport === "remote-ssh") {
    return input.remoteOpen.state.mode === "remote-links"
      ? { kind: "remote-ssh", host: input.remoteOpen.state.host }
      : { kind: "unavailable", reason: "no-route" };
  }

  if (input.remoteOpen.state.mode === "local-exec") {
    return input.canOperateHost ? LOCAL_EXEC_MODE : { kind: "unavailable", reason: "unauthorized" };
  }

  // Remote Environment (`remote-links` or `remote-unavailable`).
  // On Winograd Desktop, Open Locally is default for ALL remote Environments (workspaces & files),
  // even when an SSH route exists, unless the user opts into SSH-first (`preferSshOpen`).
  if (
    transport === "auto" &&
    input.preferSshOpen === true &&
    input.remoteOpen.state.mode === "remote-links"
  ) {
    return { kind: "remote-ssh", host: input.remoteOpen.state.host };
  }

  if (input.hasDesktopLocalMirror === true && input.hasDesktopLocalLauncher === true) {
    if (input.serverSupportsLocalMirror === true) {
      if (input.canReadRemoteFiles === false) {
        return transport !== "local-mirror" && input.remoteOpen.state.mode === "remote-links"
          ? { kind: "remote-ssh", host: input.remoteOpen.state.host }
          : { kind: "unavailable", reason: "unauthorized" };
      }

      return LOCAL_MIRROR_MODE;
    }

    if (input.serverSupportsLocalMirror === false) {
      return transport !== "local-mirror" && input.remoteOpen.state.mode === "remote-links"
        ? { kind: "remote-ssh", host: input.remoteOpen.state.host }
        : { kind: "unavailable", reason: "server-upgrade-required" };
    }
  }

  if (input.hasDesktopLocalMirror === false) {
    return transport !== "local-mirror" && input.remoteOpen.state.mode === "remote-links"
      ? { kind: "remote-ssh", host: input.remoteOpen.state.host }
      : { kind: "unavailable", reason: "desktop-required" };
  }

  if (input.remoteOpen.state.mode === "remote-links") {
    return { kind: "remote-ssh", host: input.remoteOpen.state.host };
  }

  return { kind: "unavailable", reason: "no-route" };
}

export function resolveOpenInAvailableEditors(input: {
  readonly mode: OpenInDispatchMode;
  readonly serverAvailableEditors: ReadonlyArray<EditorId>;
  readonly remoteCapableEditors: ReadonlyArray<EditorId>;
  readonly desktopLocalEditors?: ReadonlyArray<EditorId>;
  readonly includeWhenUnauthorized?: boolean;
}): ReadonlyArray<EditorId> {
  switch (input.mode.kind) {
    case "local-exec":
      return input.serverAvailableEditors;
    case "remote-ssh":
      return input.remoteCapableEditors;
    case "desktop-local":
    case "local-mirror":
      return input.desktopLocalEditors ?? [];
    case "unavailable":
      return input.mode.reason === "unauthorized" && input.includeWhenUnauthorized === true
        ? input.serverAvailableEditors
        : [];
  }
}

export function resolveAvailableCustomOpenProfiles(input: {
  readonly mode: OpenInDispatchMode;
  readonly hasDesktopLocalLauncher: boolean;
  readonly customProfiles: ReadonlyArray<CustomOpenProfile>;
}): ReadonlyArray<CustomOpenProfile> {
  if (!input.hasDesktopLocalLauncher) return [];

  if (
    input.mode.kind !== "local-exec" &&
    input.mode.kind !== "desktop-local" &&
    input.mode.kind !== "local-mirror"
  ) {
    return [];
  }

  return dedupeCustomOpenProfiles(input.customProfiles);
}

interface OpenInTargetPosition {
  readonly line?: number;
  readonly column?: number;
}

interface ParsedOpenInTarget {
  readonly path: string;
  readonly position?: OpenInTargetPosition;
}

function parseOpenInTargetPath(rawTarget: string): ParsedOpenInTarget {
  const uri = /^file:\/\//iu.test(rawTarget) ? parseFileUrlHref(rawTarget) : null;

  if (uri === null) {
    return { path: rawTarget };
  }

  const { line, column } = splitFilePathPosition("", uri.hash);
  const position: Types.Mutable<OpenInTargetPosition> = {};

  if (line !== undefined) position.line = line;

  if (column !== undefined) position.column = column;

  return {
    path: safeDecodeURIComponent(uri.path),
    position,
  };
}

function unauthorizedFailure(reveal?: boolean) {
  return AsyncResult.failure<OpenInDispatchSucceededMode, EnvironmentAuthorizationError>(
    Cause.fail(
      new EnvironmentAuthorizationError({
        requiredScope: AuthOrchestrationOperateScope,
        message:
          reveal === true
            ? m(msg("This connection cannot reveal files on this environment."))
            : m(msg("This connection cannot open an editor on this environment.")),
      }),
    ),
  );
}

async function materializeRemoteSingleFile<ServerError>(input: {
  readonly executor: OpenInDispatchExecutor<ServerError>;
  readonly targetPath: string;
  readonly parsedPath: string;
  readonly projectRoot?: string;
  readonly editor?: EditorId;
}): Promise<
  | { readonly ok: true; readonly localPath: string }
  | {
      readonly ok: false;
      readonly failure: AtomCommandResult<
        OpenInDispatchSucceededMode,
        OpenInDispatchError | ServerError
      >;
    }
> {
  const { executor } = input;
  const environmentId = executor.environmentId;
  const mirror = executor.desktopLocalMirror;

  if (environmentId === null || mirror === undefined) {
    return {
      ok: false,
      failure: AsyncResult.failure(
        Cause.fail(
          new OpenInDispatchUnavailableError({
            targetPath: input.targetPath,
            reason: "desktop-required",
          }),
        ),
      ),
    };
  }

  const workspaceRoot = input.projectRoot?.trim() ?? "";

  const relativePath =
    workspaceRoot.length > 0 ? relativePathWithinWorkspace(workspaceRoot, input.parsedPath) : null;

  if (workspaceRoot.length === 0 || relativePath === null) {
    const errorInput: Types.Mutable<ConstructorParameters<typeof OpenInDispatchFailedError>[0]> = {
      targetPath: input.targetPath,
      detail: m(
        msg("Cannot determine workspace-relative path for {path}.", { path: input.parsedPath }),
      ),
    };

    if (input.editor !== undefined) {
      errorInput.editor = input.editor;
    }

    return {
      ok: false,
      failure: AsyncResult.failure(Cause.fail(new OpenInDispatchFailedError(errorInput))),
    };
  }

  const materializeInput: Types.Mutable<DesktopLocalMirrorMaterializeFileInput> = {
    environmentId,
    workspaceRoot,
    relativePath,
  };

  if (executor.environmentLabel) {
    materializeInput.environmentLabel = executor.environmentLabel;
  }

  const materialized = await mirror.materializeFile(materializeInput);

  if (!materialized.ok) {
    const errorInput: Types.Mutable<ConstructorParameters<typeof OpenInDispatchFailedError>[0]> = {
      targetPath: input.targetPath,
      detail: materialized.message,
    };

    if (input.editor !== undefined) {
      errorInput.editor = input.editor;
    }

    return {
      ok: false,
      failure: AsyncResult.failure(Cause.fail(new OpenInDispatchFailedError(errorInput))),
    };
  }

  return { ok: true, localPath: materialized.localPath };
}

let openSessionSeq = 0;

function createOpenSessionId(): string {
  openSessionSeq += 1;

  return `local-mirror-open-${openSessionSeq}`;
}

async function materializeRemoteWorkspace<ServerError>(input: {
  readonly executor: OpenInDispatchExecutor<ServerError>;
  readonly targetPath: string;
  readonly workspaceRoot: string;
  readonly editor?: EditorId;
  readonly isCustomTerminalProfile?: boolean;
  readonly isSingleFile?: boolean;
  readonly isTerminal?: boolean;
}): Promise<
  | { readonly ok: true; readonly localPath: string }
  | {
      readonly ok: false;
      readonly failure: AtomCommandResult<
        OpenInDispatchSucceededMode,
        OpenInDispatchError | ServerError
      >;
    }
> {
  const { executor } = input;
  const environmentId = executor.environmentId;
  const mirror = executor.desktopLocalMirror;

  if (environmentId === null || mirror === undefined) {
    return {
      ok: false,
      failure: AsyncResult.failure(
        Cause.fail(
          new OpenInDispatchUnavailableError({
            targetPath: input.targetPath,
            reason: "desktop-required",
          }),
        ),
      ),
    };
  }

  const openInput: Types.Mutable<DesktopLocalMirrorOpenWorkspaceInput> = {
    environmentId,
    workspaceRoot: input.workspaceRoot,
  };

  if (executor.environmentLabel) {
    openInput.environmentLabel = executor.environmentLabel;
  }

  if (input.editor !== undefined) {
    openInput.editor = input.editor;
  }

  if (input.isCustomTerminalProfile === true) {
    openInput.isCustomTerminalProfile = true;
  }

  if (input.isSingleFile === true) {
    openInput.isSingleFile = true;
  }

  if (input.isTerminal === true) {
    openInput.isTerminal = true;
  }

  const excludedDirectories: string[] = [];

  while (true) {
    const openSessionId = createOpenSessionId();

    const attemptInput: DesktopLocalMirrorOpenWorkspaceInput = {
      ...openInput,
      openSessionId,
    };

    const progressHandle = attachLocalMirrorLaunchProgress({ mirror, openSessionId });

    const materialized = await mirror.openWorkspace(attemptInput).finally(() => {
      progressHandle.dispose();
    });

    if (materialized.ok) {
      return { ok: true, localPath: materialized.localPath };
    }

    if (
      materialized.code === "safety-valve-exceeded" &&
      executor.onSafetyValveExceeded !== undefined
    ) {
      const decision = await executor.onSafetyValveExceeded({
        environmentId,
        environmentLabel: executor.environmentLabel ?? null,
        workspaceRoot: input.workspaceRoot,
        safetyValve: materialized.safetyValve,
        excludedDirectories: [...excludedDirectories],
      });

      if (decision.action === "proceed") {
        openInput.proceedDespiteSafetyValve = true;
        continue;
      }

      if (decision.action === "exclude-directory") {
        excludedDirectories.push(decision.directoryPath);
        openInput.filterOverrides = decision.nextFilter;
        continue;
      }
    }

    const errorInput: Types.Mutable<ConstructorParameters<typeof OpenInDispatchFailedError>[0]> = {
      targetPath: input.targetPath,
      detail: materialized.message,
    };

    if (input.editor !== undefined) {
      errorInput.editor = input.editor;
    }

    return {
      ok: false,
      failure: AsyncResult.failure(Cause.fail(new OpenInDispatchFailedError(errorInput))),
    };
  }
}

export async function executeOpenInDispatch<ServerError>(
  request: OpenInDispatchRequest,
  executor: OpenInDispatchExecutor<ServerError>,
): Promise<AtomCommandResult<OpenInDispatchSucceededMode, OpenInDispatchError | ServerError>> {
  if (
    request.action === "open-profile" ||
    request.action === "open-terminal" ||
    request.action === "copy-local-path"
  ) {
    const launcher = executor.desktopLocalLauncher;

    if (launcher === undefined) {
      return AsyncResult.failure(
        Cause.fail(
          new OpenInDispatchUnavailableError({
            targetPath: request.targetPath,
            reason: "no-route",
          }),
        ),
      );
    }

    const parsed = parseOpenInTargetPath(request.targetPath);
    let resolvedLocalPath = parsed.path;
    let succeededMode: OpenInDispatchSucceededMode = "desktop-local";

    const mirrorRoot = request.workspaceRoot ?? request.projectRoot;

    const isRemoteLocalMirrorAvailable =
      request.transport !== "desktop-local" &&
      executor.remoteOpen.isResolved &&
      executor.remoteOpen.state.mode !== "local-exec" &&
      executor.serverSupportsLocalMirror === true &&
      executor.desktopLocalMirror !== undefined;

    if (isRemoteLocalMirrorAvailable) {
      if (request.isFile === true && mirrorRoot !== undefined) {
        const materialized = await materializeRemoteSingleFile({
          executor,
          targetPath: request.targetPath,
          parsedPath: parsed.path,
          projectRoot: mirrorRoot,
        });

        if (!materialized.ok) return materialized.failure;
        resolvedLocalPath = materialized.localPath;
        succeededMode = "local-mirror";
      } else if (request.isFile !== true) {
        const materialized = await materializeRemoteWorkspace({
          executor,
          targetPath: request.targetPath,
          workspaceRoot: parsed.path,
          isCustomTerminalProfile: request.action === "open-profile",
          isTerminal: request.action === "open-terminal" || request.action === "copy-local-path",
        });

        if (!materialized.ok) return materialized.failure;
        resolvedLocalPath = materialized.localPath;
        succeededMode = "local-mirror";
      }
    }

    let result;

    if (request.action === "open-profile") {
      const profileInput: Types.Mutable<DesktopOpenLocalProfileInput> = {
        path: resolvedLocalPath,
        profileId: request.profileId,
      };

      if (request.isFile !== undefined) profileInput.isFile = request.isFile;

      result = await launcher.openProfile(profileInput);
    } else if (request.action === "open-terminal") {
      result = await launcher.openInTerminal({ path: resolvedLocalPath });
    } else {
      result = await launcher.copyPath(resolvedLocalPath);
    }

    return result.ok
      ? AsyncResult.success(succeededMode)
      : AsyncResult.failure(
          Cause.fail(
            new OpenInDispatchFailedError({
              targetPath: request.targetPath,
              detail: result.message,
            }),
          ),
        );
  }

  const canOperateHost =
    executor.environmentId !== null && executor.checkHostScope(executor.environmentId);

  const canReadRemoteFiles =
    executor.environmentId !== null && executor.checkReadRemoteFilesScope !== undefined
      ? executor.checkReadRemoteFilesScope(executor.environmentId)
      : undefined;

  const modeInput: Types.Mutable<ResolveOpenInDispatchModeInput> = {
    environmentId: executor.environmentId,
    remoteOpen: executor.remoteOpen,
    canOperateHost,
    hasDesktopLocalLauncher: executor.desktopLocalLauncher !== undefined,
  };

  if (executor.desktopLocalMirror !== undefined) {
    modeInput.hasDesktopLocalMirror = true;
  }

  if (executor.serverSupportsLocalMirror !== undefined) {
    modeInput.serverSupportsLocalMirror = executor.serverSupportsLocalMirror;
  }

  if (canReadRemoteFiles !== undefined) {
    modeInput.canReadRemoteFiles = canReadRemoteFiles;
  }

  if (executor.preferSshOpen === true) {
    modeInput.preferSshOpen = true;
  }

  if (request.isFile === true) {
    modeInput.isFileTarget = true;
  }

  if (request.transport !== undefined) modeInput.transport = request.transport;

  const mode = resolveOpenInDispatchMode(modeInput);

  if (mode.kind === "unavailable") {
    if (mode.reason === "no-environment") {
      return AsyncResult.failure(
        Cause.fail(new OpenInEnvironmentRequiredError({ targetPath: request.targetPath })),
      );
    }

    if (mode.reason === "unauthorized") {
      return unauthorizedFailure(request.reveal);
    }

    return AsyncResult.failure(
      Cause.fail(
        new OpenInDispatchUnavailableError({
          targetPath: request.targetPath,
          reason: mode.reason,
        }),
      ),
    );
  }

  const parsed = parseOpenInTargetPath(request.targetPath);

  if (mode.kind === "local-mirror") {
    const launcher = executor.desktopLocalLauncher;

    if (launcher === undefined) {
      return AsyncResult.failure(
        Cause.fail(
          new OpenInDispatchUnavailableError({
            targetPath: request.targetPath,
            reason: "desktop-required",
          }),
        ),
      );
    }

    const materialized =
      request.isFile === true
        ? await (() => {
            const mirrorRoot = request.workspaceRoot ?? request.projectRoot;

            const materializeArgs: Types.Mutable<
              Parameters<typeof materializeRemoteSingleFile<ServerError>>[0]
            > = {
              executor,
              targetPath: request.targetPath,
              parsedPath: parsed.path,
              editor: request.editor,
            };

            if (mirrorRoot !== undefined) {
              materializeArgs.projectRoot = mirrorRoot;
            }

            return materializeRemoteSingleFile(materializeArgs);
          })()
        : await materializeRemoteWorkspace({
            executor,
            targetPath: request.targetPath,
            workspaceRoot: parsed.path,
            editor: request.editor,
          });

    if (!materialized.ok) return materialized.failure;

    const openPathInput: Types.Mutable<DesktopOpenLocalPathInput> = {
      path: materialized.localPath,
      editor: request.editor,
    };

    if (parsed.position !== undefined) openPathInput.position = parsed.position;

    if (request.reveal === true) openPathInput.reveal = true;

    const result = await launcher.openPath(openPathInput);

    return result.ok
      ? AsyncResult.success("local-mirror")
      : AsyncResult.failure(
          Cause.fail(
            new OpenInDispatchFailedError({
              targetPath: request.targetPath,
              editor: request.editor,
              detail: result.message,
            }),
          ),
        );
  }

  if (mode.kind === "desktop-local") {
    const launcher = executor.desktopLocalLauncher;

    if (launcher === undefined) {
      return AsyncResult.failure(
        Cause.fail(
          new OpenInDispatchUnavailableError({
            targetPath: request.targetPath,
            reason: "no-route",
          }),
        ),
      );
    }

    const openPathInput: Types.Mutable<DesktopOpenLocalPathInput> = {
      path: parsed.path,
      editor: request.editor,
    };

    if (parsed.position !== undefined) openPathInput.position = parsed.position;

    if (request.projectRoot !== undefined) openPathInput.projectRoot = request.projectRoot;

    if (request.reveal === true) openPathInput.reveal = true;

    const result = await launcher.openPath(openPathInput);

    return result.ok
      ? AsyncResult.success("desktop-local")
      : AsyncResult.failure(
          Cause.fail(
            new OpenInDispatchFailedError({
              targetPath: request.targetPath,
              editor: request.editor,
              detail: result.message,
            }),
          ),
        );
  }

  if (mode.kind === "remote-ssh") {
    const remoteInput: Types.Mutable<Parameters<typeof buildRemoteOpenUrl>[0]> = {
      editor: request.editor,
      ...mode.host,
      absolutePath: parsed.path,
    };

    if (request.isFile !== undefined) remoteInput.isFile = request.isFile;

    const url = buildRemoteOpenUrl(remoteInput);

    if (url === undefined) {
      return AsyncResult.failure(
        Cause.fail(
          new OpenInDispatchFailedError({
            targetPath: request.targetPath,
            editor: request.editor,
          }),
        ),
      );
    }

    const opened = await executor.openRemoteUrl(url);

    return opened
      ? AsyncResult.success("remote-ssh")
      : AsyncResult.failure(
          Cause.fail(
            new OpenInDispatchFailedError({
              targetPath: request.targetPath,
              editor: request.editor,
            }),
          ),
        );
  }

  const environmentId = executor.environmentId;

  if (environmentId === null) {
    return AsyncResult.failure(
      Cause.fail(new OpenInEnvironmentRequiredError({ targetPath: request.targetPath })),
    );
  }

  const input: Types.Mutable<LaunchEditorInput> = {
    cwd: parsed.path,
    editor: request.editor,
  };

  if (parsed.position !== undefined) input.position = parsed.position;

  if (request.projectRoot !== undefined) input.projectRoot = request.projectRoot;

  if (request.reveal === true) input.reveal = true;

  const result = await executor.openInServerEditor({ environmentId, input });

  return mapAtomCommandResult(result, () => "local-exec" as const);
}

export function getDesktopLocalLauncherBridge(): DesktopLocalLauncherBridge | undefined {
  return typeof window !== "undefined" ? window.desktopBridge?.localLauncher : undefined;
}

export function getDesktopLocalMirrorBridge(): DesktopLocalMirrorBridge | undefined {
  return typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;
}

export interface UseOpenInDispatchConfig {
  readonly transport?: OpenInDispatchTransport;
  readonly isFileTarget?: boolean;
}

export function useOpenInDispatch(
  environmentId: EnvironmentId | null,
  options?: string | Omit<AtomCommandOptions, "signal">,
  config?: UseOpenInDispatchConfig,
) {
  const transport = config?.transport;
  const isFileTarget = config?.isFileTarget;

  const remoteOpen = useRemoteOpenResolution(environmentId);
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canReadRemoteFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const remoteCapableEditors = useRemoteCapableEditors();
  const desktopLocalEditors = useDesktopLocalEditors();
  const openInServerEditor = useAtomCommand(shellEnvironment.openInEditor, options);
  const desktopLocalLauncher = getDesktopLocalLauncherBridge();
  const desktopLocalMirror = getDesktopLocalMirrorBridge();
  const hasDesktopLocalLauncher = desktopLocalLauncher !== undefined;
  const serverSupportsLocalMirror = remoteOpen.serverSupportsLocalMirror === true;
  const environmentLabel = remoteOpen.environmentLabel ?? null;
  const preferSshOpen = useClientSettings((settings) => settings.preferSshOpen) === true;

  const modeInput: Types.Mutable<ResolveOpenInDispatchModeInput> = {
    environmentId,
    remoteOpen,
    canOperateHost,
    canReadRemoteFiles,
    serverSupportsLocalMirror,
    hasDesktopLocalLauncher,
    hasDesktopLocalMirror: desktopLocalMirror !== undefined,
    preferSshOpen,
  };

  if (isFileTarget === true) {
    modeInput.isFileTarget = true;
  }

  if (transport !== undefined) modeInput.transport = transport;

  const mode = resolveOpenInDispatchMode(modeInput);

  const canOpenOverSsh = remoteOpen.isResolved && remoteOpen.state.mode === "remote-links";

  const canOpenLocally =
    remoteOpen.isResolved &&
    remoteOpen.state.mode !== "local-exec" &&
    desktopLocalMirror !== undefined &&
    hasDesktopLocalLauncher &&
    serverSupportsLocalMirror &&
    canReadRemoteFiles;

  const dispatch = (request: OpenInDispatchRequest) => {
    const executor: Types.Mutable<
      OpenInDispatchExecutor<
        Awaited<ReturnType<typeof openInServerEditor>> extends AtomCommandResult<void, infer E>
          ? E
          : never
      >
    > = {
      environmentId,
      environmentLabel,
      remoteOpen,
      checkHostScope: (id) => readEnvironmentScope(id, AuthOrchestrationOperateScope),
      checkReadRemoteFilesScope: (id) => readEnvironmentScope(id, AuthFilesystemReadScope),
      serverSupportsLocalMirror,
      preferSshOpen,
      openInServerEditor,
      openRemoteUrl: openRemoteEditorUrl,
      onSafetyValveExceeded: requestLocalMirrorSafetyValveDecision,
    };

    if (desktopLocalLauncher !== undefined) {
      executor.desktopLocalLauncher = desktopLocalLauncher;
    }

    if (desktopLocalMirror !== undefined) {
      executor.desktopLocalMirror = desktopLocalMirror;
    }

    return executeOpenInDispatch(request, executor);
  };

  return {
    mode,
    remoteOpen,
    canOperateHost,
    canReadRemoteFiles,
    serverSupportsLocalMirror,
    hasDesktopLocalLauncher,
    canOpenOverSsh,
    canOpenLocally,
    remoteCapableEditors,
    desktopLocalEditors,
    dispatch,
  };
}
