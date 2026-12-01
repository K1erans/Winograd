import {
  AuthOrchestrationOperateScope,
  EDITORS,
  EditorId,
  EnvironmentAuthorizationError,
  EnvironmentId,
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
import { m } from "./i18n/messages";
import {
  executeOpenInDispatch,
  getDesktopLocalLauncherBridge,
  OpenInEnvironmentRequiredError,
  resolveOpenInAvailableEditors,
  resolveOpenInDispatchMode,
  type OpenInDispatchError,
  type OpenInDispatchExecutor,
  type OpenInDispatchRequest,
} from "./openInDispatch";
import {
  openRemoteEditorUrl,
  readRemoteCapableEditors,
  readRemoteOpenResolution,
} from "./remoteOpen";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";
import { readEnvironmentScope } from "./state/session";

const LAST_EDITOR_KEY = "t3code:last-editor";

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

function resolveAndPersistPreferredEditor(availableEditors: readonly EditorId[]): EditorId | null {
  const availableEditorIds = new Set(availableEditors);
  let stored: EditorId | null = null;

  try {
    stored = getLocalStorageItem(LAST_EDITOR_KEY, EditorId);
  } catch (error) {
    console.warn("Could not read the preferred editor.", error);
  }

  if (stored && availableEditorIds.has(stored)) return stored;
  const editor = EDITORS.find((editor) => availableEditorIds.has(editor.id))?.id ?? null;

  if (editor) {
    try {
      setLocalStorageItem(LAST_EDITOR_KEY, editor, EditorId);
    } catch (error) {
      console.warn("Could not save the preferred editor.", error);
    }
  }

  return editor ?? null;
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
      EditorId,
      OpenInEditorError | OpenInDispatchError | PreferredEditorUnavailableError
    >
  > => {
    if (environmentId === null) {
      return AsyncResult.failure(Cause.fail(new OpenInEnvironmentRequiredError({ targetPath })));
    }

    const remoteOpen = readRemoteOpenResolution(environmentId);
    const desktopLocalLauncher = getDesktopLocalLauncherBridge();
    const canOperateHost = readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

    const mode = resolveOpenInDispatchMode({
      environmentId,
      remoteOpen,
      canOperateHost,
      hasDesktopLocalLauncher: desktopLocalLauncher !== undefined,
    });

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
    });

    const editor = resolveAndPersistPreferredEditor(effectiveEditors);

    if (!editor) {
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

    const request: Types.Mutable<
      Extract<OpenInDispatchRequest, { readonly action: "open-editor" }>
    > = {
      action: "open-editor",
      targetPath,
      editor,
    };

    if (projectRoot) request.projectRoot = projectRoot;

    if (options?.isFile !== undefined) request.isFile = options.isFile;

    const executor: Types.Mutable<
      OpenInDispatchExecutor<AtomCommandFailure<Awaited<ReturnType<typeof openInServerEditor>>>>
    > = {
      environmentId,
      remoteOpen,
      checkHostScope: (id) => readEnvironmentScope(id, AuthOrchestrationOperateScope),
      openInServerEditor,
      openRemoteUrl: openRemoteEditorUrl,
    };

    if (desktopLocalLauncher !== undefined) {
      executor.desktopLocalLauncher = desktopLocalLauncher;
    }

    const result = await executeOpenInDispatch(request, executor);

    return mapAtomCommandResult(result, () => editor);
  };
}
