import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  CustomOpenProfileId,
  EDITORS,
  EditorId,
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
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";
import { getClientSettings } from "./hooks/useSettings";
import { m } from "./i18n/messages";
import {
  createOpenInDispatchExecutor,
  executeOpenInDispatch,
  OpenInEnvironmentRequiredError,
  resolveAvailableCustomOpenProfiles,
  resolveOpenInAvailableEditors,
  resolveOpenInDispatchMode,
  type OpenInDispatchError,
  type OpenInDispatchRequest,
} from "./openInDispatch";
import {
  readDesktopLocalEditors,
  readRemoteCapableEditors,
  readRemoteOpenResolution,
} from "./remoteOpen";
import { readEnvironmentScope } from "./state/session";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";

const LAST_EDITOR_KEY = "t3code:last-editor";
const PREFIX = "profile:";

export type CustomOpenProfileTargetId = `${typeof PREFIX}${CustomOpenProfileId}`;

export type OpenInTargetId = EditorId | CustomOpenProfileTargetId;

const TargetSchema = Schema.Union([
  EditorId,
  Schema.String.check(Schema.isPattern(/^profile:[^\p{Cc}]+$/u)),
]);

const [isProfileId, isEditorId] = [Schema.is(CustomOpenProfileId), Schema.is(EditorId)];

export const toCustomOpenProfileTargetId = (id: CustomOpenProfileId): CustomOpenProfileTargetId =>
  `${PREFIX}${id}`;

export function parseCustomOpenProfileTargetId(
  target: string | null | undefined,
): CustomOpenProfileId | null {
  if (!target?.startsWith(PREFIX)) return null;
  const id = target.slice(PREFIX.length);

  return isProfileId(id) ? id : null;
}

class PreferredEditorUnavailableError extends Schema.TaggedError<PreferredEditorUnavailableError>()(
  "PreferredEditorUnavailableError",
  {
    environmentId: EnvironmentId,
    targetPath: Schema.String,
    availableEditorIds: Schema.Array(EditorId),
  },
) {
  override get message() {
    return m(
      msg("No available editor can open {targetPath} in environment {environmentId}.", {
        targetPath: this.targetPath,
        environmentId: this.environmentId,
      }),
    );
  }
}

function resolvePreferredTarget(
  stored: string | null,
  availableEditors: readonly EditorId[],
  customProfiles: readonly CustomOpenProfile[],
): OpenInTargetId | null {
  const pid = parseCustomOpenProfileTargetId(stored);

  if (pid !== null && findCustomOpenProfile(customProfiles, pid))
    return toCustomOpenProfileTargetId(pid);

  if (stored !== null && isEditorId(stored) && availableEditors.includes(stored)) return stored;

  return (
    EDITORS.find((e) => availableEditors.includes(e.id))?.id ??
    (customProfiles[0] ? toCustomOpenProfileTargetId(customProfiles[0].id) : null)
  );
}

export function usePreferredEditor(availableEditors: ReadonlyArray<EditorId>) {
  const [lastEditor, setLastEditor] = useLocalStorage(LAST_EDITOR_KEY, null, EditorId);

  return [
    lastEditor && availableEditors.includes(lastEditor)
      ? lastEditor
      : (EDITORS.find((e) => availableEditors.includes(e.id))?.id ?? null),
    setLastEditor,
  ] as const;
}

export function usePreferredOpenTarget(
  availableEditors: ReadonlyArray<EditorId>,
  customProfiles: ReadonlyArray<CustomOpenProfile>,
) {
  const [lastTarget, setLastTarget] = useLocalStorage(LAST_EDITOR_KEY, null, TargetSchema);

  return [
    resolvePreferredTarget(lastTarget, availableEditors, customProfiles),
    setLastTarget,
  ] as const;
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
    options?: {
      readonly isFile?: boolean | undefined;
      readonly workspaceRoot?: string | undefined;
    },
  ): Promise<
    AtomCommandResult<
      OpenInTargetId,
      OpenInEditorError | OpenInDispatchError | PreferredEditorUnavailableError
    >
  > => {
    if (environmentId === null)
      return AsyncResult.failure(Cause.fail(new OpenInEnvironmentRequiredError({ targetPath })));
    const remoteOpen = readRemoteOpenResolution(environmentId);
    const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
    const hasDesktopLocalLauncher = bridge?.localLauncher !== undefined;
    const settings = getClientSettings();
    const preferSshOpen = settings.preferSshOpen === true;

    const mode = resolveOpenInDispatchMode({
      environmentId,
      remoteOpen,
      canOperateHost: readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
      canReadRemoteFiles: readEnvironmentScope(environmentId, AuthFilesystemReadScope),
      serverSupportsLocalMirror: remoteOpen.serverSupportsLocalMirror,
      hasDesktopLocalLauncher,
      hasDesktopLocalMirror: bridge?.localMirror !== undefined,
      preferSshOpen,
    });

    const effectiveEditors = resolveOpenInAvailableEditors({
      mode,
      serverAvailableEditors: availableEditors,
      remoteCapableEditors: readRemoteCapableEditors(),
      desktopLocalEditors: readDesktopLocalEditors(),
      includeWhenUnauthorized: true,
    });

    const availableProfiles = resolveAvailableCustomOpenProfiles({
      mode,
      hasDesktopLocalLauncher,
      customProfiles: settings.customOpenProfiles,
    });

    let stored: string | null = null;

    try {
      stored = getLocalStorageItem(LAST_EDITOR_KEY, TargetSchema);
    } catch (error) {
      console.warn("Could not read the preferred editor.", error);
    }

    const target = resolvePreferredTarget(stored, effectiveEditors, availableProfiles);

    if (target !== null && target !== stored) {
      try {
        setLocalStorageItem(LAST_EDITOR_KEY, target, TargetSchema);
      } catch (error) {
        console.warn("Could not save the preferred editor.", error);
      }
    }

    if (!target)
      return AsyncResult.failure(
        Cause.fail(
          new PreferredEditorUnavailableError({
            environmentId,
            targetPath,
            availableEditorIds: effectiveEditors,
          }),
        ),
      );

    const common = {
      targetPath,
      projectRoot: (options?.workspaceRoot ?? projectRoot) || undefined,
      isFile: options?.isFile,
    };

    const profileId = parseCustomOpenProfileTargetId(target);

    const request: OpenInDispatchRequest =
      profileId !== null
        ? { action: "open-profile", profileId, ...common }
        : // SAFETY: target is not a custom profile id, so it is a built-in EditorId.
          { action: "open-editor", editor: target as EditorId, ...common };

    return mapAtomCommandResult(
      await executeOpenInDispatch(
        request,
        createOpenInDispatchExecutor({
          environmentId,
          remoteOpen,
          preferSshOpen,
          openInServerEditor,
        }),
      ),
      () => target,
    );
  };
}
