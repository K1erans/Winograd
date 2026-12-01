import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  CustomOpenProfileId,
  EDITORS,
  EditorId,
  EnvironmentAuthorizationError,
  EnvironmentId,
  findCustomOpenProfile,
  type CustomOpenProfile,
} from "@t3tools/contracts";
import {
  mapAtomCommandResult,
  type AtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";
import { getClientSettings } from "./hooks/useSettings";
import { m } from "./i18n/messages";
import {
  executeOpenInDispatch,
  getDesktopLocalLauncherBridge,
  getDesktopLocalMirrorBridge,
  OpenInEnvironmentRequiredError,
  resolveAvailableCustomOpenProfiles,
  resolveOpenInAvailableEditors,
  resolveOpenInDispatchMode,
  type OpenInDispatchError,
  type OpenInDispatchExecutor,
  type OpenInDispatchRequest,
} from "./openInDispatch";
import {
  openRemoteEditorUrl,
  readDesktopLocalEditors,
  readRemoteCapableEditors,
  readRemoteOpenResolution,
} from "./remoteOpen";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";
import { readEnvironmentScope } from "./state/session";

const LAST_EDITOR_KEY = "t3code:last-editor";
const CUSTOM_PROFILE_TARGET_PREFIX = "profile:";

export type CustomOpenProfileTargetId =
  `${typeof CUSTOM_PROFILE_TARGET_PREFIX}${CustomOpenProfileId}`;

const CustomOpenProfileTargetIdSchema = Schema.String.check(
  Schema.isPattern(/^profile:[^\p{Cc}]+$/u),
);

const OpenInTargetIdSchema = Schema.Union([EditorId, CustomOpenProfileTargetIdSchema]);
const isCustomOpenProfileId = Schema.is(CustomOpenProfileId);
const isEditorId = Schema.is(EditorId);

export type OpenInTargetId = EditorId | CustomOpenProfileTargetId;

export function toCustomOpenProfileTargetId(
  profileId: CustomOpenProfileId,
): CustomOpenProfileTargetId {
  return `${CUSTOM_PROFILE_TARGET_PREFIX}${profileId}`;
}

export function parseCustomOpenProfileTargetId(
  target: string | null | undefined,
): CustomOpenProfileId | null {
  if (!target || !target.startsWith(CUSTOM_PROFILE_TARGET_PREFIX)) return null;
  const profileId = target.slice(CUSTOM_PROFILE_TARGET_PREFIX.length);

  return isCustomOpenProfileId(profileId) ? profileId : null;
}

class PreferredEditorUnavailableError extends Schema.TaggedError<PreferredEditorUnavailableError>()(
  "PreferredEditorUnavailableError",
  {
    environmentId: EnvironmentId,
    targetPath: Schema.String,
    availableEditorIds: Schema.Array(EditorId),
  },
) {
  override get message(): string {
    return m(
      msg("No available editor can open {targetPath} in environment {environmentId}.", {
        targetPath: this.targetPath,
        environmentId: this.environmentId,
      }),
    );
  }
}

export function usePreferredEditor(availableEditors: ReadonlyArray<EditorId>) {
  const [lastEditor, setLastEditor] = useLocalStorage(LAST_EDITOR_KEY, null, EditorId);

  const effectiveEditor =
    lastEditor && availableEditors.includes(lastEditor)
      ? lastEditor
      : (EDITORS.find((editor) => availableEditors.includes(editor.id))?.id ?? null);

  return [effectiveEditor, setLastEditor] as const;
}

export function usePreferredOpenTarget(
  availableEditors: ReadonlyArray<EditorId>,
  customProfiles: ReadonlyArray<CustomOpenProfile>,
) {
  const [lastTarget, setLastTarget] = useLocalStorage(LAST_EDITOR_KEY, null, OpenInTargetIdSchema);

  let effectiveTarget: OpenInTargetId | null = null;

  if (lastTarget !== null) {
    const profileId = parseCustomOpenProfileTargetId(lastTarget);

    if (profileId !== null) {
      if (findCustomOpenProfile(customProfiles, profileId) !== undefined) {
        effectiveTarget = toCustomOpenProfileTargetId(profileId);
      }
    } else if (isEditorId(lastTarget) && availableEditors.includes(lastTarget)) {
      effectiveTarget = lastTarget;
    }
  }

  if (effectiveTarget === null) {
    const firstBuiltIn = EDITORS.find((editor) => availableEditors.includes(editor.id))?.id ?? null;

    effectiveTarget =
      firstBuiltIn ??
      (customProfiles[0] !== undefined ? toCustomOpenProfileTargetId(customProfiles[0].id) : null);
  }

  const setPreferredTarget = (target: OpenInTargetId | null) => {
    setLastTarget(target);
  };

  return [effectiveTarget, setPreferredTarget] as const;
}

function resolveAndPersistPreferredOpenTarget(
  availableEditors: readonly EditorId[],
  customProfiles: readonly CustomOpenProfile[],
): OpenInTargetId | null {
  const availableEditorIds = new Set(availableEditors);
  let stored: OpenInTargetId | null = null;

  try {
    const raw = getLocalStorageItem(LAST_EDITOR_KEY, OpenInTargetIdSchema);

    if (raw !== null) {
      // SAFETY: OpenInTargetIdSchema matches EditorId or `profile:<CustomOpenProfileId>`.
      stored = raw as OpenInTargetId;
    }
  } catch (error) {
    console.warn("Could not read the preferred editor.", error);
  }

  if (stored !== null) {
    const profileId = parseCustomOpenProfileTargetId(stored);

    if (profileId !== null) {
      if (findCustomOpenProfile(customProfiles, profileId) !== undefined) {
        return toCustomOpenProfileTargetId(profileId);
      }
    } else if (isEditorId(stored) && availableEditorIds.has(stored)) {
      return stored;
    }
  }

  const fallback: OpenInTargetId | null =
    EDITORS.find((editor) => availableEditorIds.has(editor.id))?.id ??
    (customProfiles[0] !== undefined ? toCustomOpenProfileTargetId(customProfiles[0].id) : null);

  if (fallback !== null) {
    try {
      setLocalStorageItem(LAST_EDITOR_KEY, fallback, OpenInTargetIdSchema);
    } catch (error) {
      console.warn("Could not save the preferred editor.", error);
    }
  }

  return fallback;
}

export function useOpenInPreferredEditor(
  environmentId: EnvironmentId | null,
  availableEditors: readonly EditorId[],
  projectRoot?: string,
) {
  const openInServerEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });

  type OpenInEditorError = AtomCommandFailure<Awaited<ReturnType<typeof openInServerEditor>>>;

  return async (
    targetPath: string,
    options?: { readonly isFile?: boolean },
  ): Promise<
    AtomCommandResult<
      OpenInTargetId,
      OpenInEditorError | OpenInDispatchError | PreferredEditorUnavailableError
    >
  > => {
    if (environmentId === null) {
      return AsyncResult.failure(Cause.fail(new OpenInEnvironmentRequiredError({ targetPath })));
    }

    const remoteOpen = readRemoteOpenResolution(environmentId);
    const desktopLocalLauncher = getDesktopLocalLauncherBridge();
    const desktopLocalMirror = getDesktopLocalMirrorBridge();
    const canOperateHost = readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
    const canReadRemoteFiles = readEnvironmentScope(environmentId, AuthFilesystemReadScope);
    const serverSupportsLocalMirror = remoteOpen.serverSupportsLocalMirror === true;
    const preferSshOpen = getClientSettings().preferSshOpen === true;

    const modeInput: Types.Mutable<Parameters<typeof resolveOpenInDispatchMode>[0]> = {
      environmentId,
      remoteOpen,
      canOperateHost,
      canReadRemoteFiles,
      serverSupportsLocalMirror,
      hasDesktopLocalLauncher: desktopLocalLauncher !== undefined,
      hasDesktopLocalMirror: desktopLocalMirror !== undefined,
      preferSshOpen,
    };

    if (options?.isFile === true) {
      modeInput.isFileTarget = true;
    }

    const mode = resolveOpenInDispatchMode(modeInput);

    if (mode.kind === "unavailable" && mode.reason === "unauthorized") {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthOrchestrationOperateScope,
            message: m(msg("This connection cannot open an editor on this environment.")),
          }),
        ),
      );
    }

    const effectiveEditors = resolveOpenInAvailableEditors({
      mode,
      serverAvailableEditors: availableEditors,
      remoteCapableEditors: readRemoteCapableEditors(),
      desktopLocalEditors: readDesktopLocalEditors(),
    });

    const availableProfiles = resolveAvailableCustomOpenProfiles({
      mode,
      hasDesktopLocalLauncher: desktopLocalLauncher !== undefined,
      customProfiles: getClientSettings().customOpenProfiles,
    });

    const target = resolveAndPersistPreferredOpenTarget(effectiveEditors, availableProfiles);

    if (!target) {
      return AsyncResult.failure(
        Cause.fail(
          new PreferredEditorUnavailableError({
            environmentId,
            targetPath,
            availableEditorIds: effectiveEditors,
          }),
        ),
      );
    }

    const profileId = parseCustomOpenProfileTargetId(target);

    let request: OpenInDispatchRequest;

    if (profileId !== null) {
      const profileRequest: Types.Mutable<
        Extract<OpenInDispatchRequest, { readonly action: "open-profile" }>
      > = {
        action: "open-profile",
        targetPath,
        profileId,
      };

      if (projectRoot) profileRequest.projectRoot = projectRoot;

      if (options?.isFile !== undefined) profileRequest.isFile = options.isFile;

      request = profileRequest;
    } else {
      // SAFETY: target is not a custom profile id, so it is a built-in EditorId.
      const editorRequest: Types.Mutable<
        Extract<OpenInDispatchRequest, { readonly action: "open-editor" }>
      > = {
        action: "open-editor",
        targetPath,
        editor: target as EditorId,
      };

      if (projectRoot) editorRequest.projectRoot = projectRoot;

      if (options?.isFile !== undefined) editorRequest.isFile = options.isFile;

      request = editorRequest;
    }

    const executor: Types.Mutable<
      OpenInDispatchExecutor<AtomCommandFailure<Awaited<ReturnType<typeof openInServerEditor>>>>
    > = {
      environmentId,
      remoteOpen,
      checkHostScope: (id) => readEnvironmentScope(id, AuthOrchestrationOperateScope),
      checkReadRemoteFilesScope: (id) => readEnvironmentScope(id, AuthFilesystemReadScope),
      serverSupportsLocalMirror,
      preferSshOpen,
      openInServerEditor,
      openRemoteUrl: openRemoteEditorUrl,
    };

    if (desktopLocalLauncher !== undefined) {
      executor.desktopLocalLauncher = desktopLocalLauncher;
    }

    if (desktopLocalMirror !== undefined) {
      executor.desktopLocalMirror = desktopLocalMirror;
    }

    const result = await executeOpenInDispatch(request, executor);

    return mapAtomCommandResult(result, () => target);
  };
}
