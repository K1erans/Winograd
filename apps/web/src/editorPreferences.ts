import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CustomOpenProfileId,
  findCustomOpenProfile,
  type CustomOpenProfile,
} from "@t3tools/contracts/customOpenProfile";
import { EDITORS, EditorId } from "@t3tools/contracts/editor";
import {
  mapAtomCommandResult,
  type AtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-react";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";
import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import { getClientSettings } from "./hooks/useSettings";
import {
  createOpenInDispatchExecutor,
  executeOpenInDispatch,
  OpenInEnvironmentRequiredError,
  readOpenInDispatchTargets,
  type OpenInDispatchError,
  type OpenInDispatchRequest,
} from "./openInDispatch";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";

const LAST_EDITOR_KEY = "t3code:last-editor";

export type OpenInTargetId = EditorId | `profile:${CustomOpenProfileId}`;

const TargetSchema = Schema.Union([
  EditorId,
  Schema.String.check(Schema.isPattern(/^profile:[^\p{Cc}]+$/u)),
]);

const [isProfileId, isEditorId] = [Schema.is(CustomOpenProfileId), Schema.is(EditorId)];

export const toCustomOpenProfileTargetId = (id: CustomOpenProfileId) => `profile:${id}` as const;

export const parseCustomOpenProfileTargetId = (t: string | null | undefined) => {
  const id = t?.startsWith("profile:") ? t.slice(8) : null;

  return id !== null && isProfileId(id) ? id : null;
};

class PreferredEditorUnavailableError extends Schema.TaggedError<PreferredEditorUnavailableError>()(
  "PreferredEditorUnavailableError",
  {
    environmentId: EnvironmentId,
    targetPath: Schema.String,
    availableEditorIds: Schema.Array(EditorId),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`No available editor can open ${{ targetPath: this.targetPath }} in environment ${{ environmentId: this.environmentId }}.`,
    ];
  }
}

const resolvePreferredTarget = (
  stored: string | null,
  editors: readonly EditorId[],
  profiles: readonly CustomOpenProfile[],
): OpenInTargetId | null => {
  const pid = parseCustomOpenProfileTargetId(stored);

  return pid && findCustomOpenProfile(profiles, pid)
    ? toCustomOpenProfileTargetId(pid)
    : stored && isEditorId(stored) && editors.includes(stored)
      ? stored
      : (EDITORS.find((e) => editors.includes(e.id))?.id ??
        (profiles[0] ? toCustomOpenProfileTargetId(profiles[0].id) : null));
};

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
  const [last, setLast] = useLocalStorage(LAST_EDITOR_KEY, null, TargetSchema);

  return [resolvePreferredTarget(last, availableEditors, customProfiles), setLast] as const;
}

export function useOpenInPreferredEditor(
  environmentId: EnvironmentId | null,
  availableEditors: readonly EditorId[],
  projectRoot?: string,
) {
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });

  type OpenInEditorError = AtomCommandFailure<Awaited<ReturnType<typeof openInEditor>>>;

  return async (
    targetPath: string,
    options?: {
      readonly isFile?: boolean | undefined;
      readonly workspaceRoot?: string | undefined;
      readonly exactPath?: boolean | undefined;
    },
  ): Promise<
    AtomCommandResult<
      OpenInTargetId,
      OpenInEditorError | OpenInDispatchError | PreferredEditorUnavailableError
    >
  > => {
    if (environmentId === null) {
      return AsyncResult.failure(Cause.fail(new OpenInEnvironmentRequiredError({ targetPath })));
    }

    const { mode, remoteOpen, preferSshOpen, effectiveEditors, availableProfiles } =
      readOpenInDispatchTargets(environmentId, availableEditors, getClientSettings());

    let stored: string | null = null;

    try {
      stored = getLocalStorageItem(LAST_EDITOR_KEY, TargetSchema);
    } catch (error) {
      console.warn("Could not read the preferred editor.", error);
    }

    const editor = resolvePreferredTarget(stored, effectiveEditors, availableProfiles);

    if (editor && editor !== stored && mode.kind !== "unavailable") {
      try {
        setLocalStorageItem(LAST_EDITOR_KEY, editor, TargetSchema);
      } catch (error) {
        console.warn("Could not save the preferred editor.", error);
      }
    }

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

    const base = {
      targetPath,
      projectRoot: (options?.workspaceRoot ?? projectRoot) || undefined,
      isFile: options?.isFile,
      ...(options?.exactPath && { exactPath: true }),
    };

    const pid = parseCustomOpenProfileTargetId(editor);

    const req: OpenInDispatchRequest = pid
      ? { action: "open-profile", profileId: pid, ...base }
      : // SAFETY: editor is not a custom profile id, so it is a built-in EditorId.
        { action: "open-editor", editor: editor as EditorId, ...base };

    const result = await executeOpenInDispatch(
      req,
      createOpenInDispatchExecutor({
        environmentId,
        remoteOpen,
        preferSshOpen,
        openInServerEditor: openInEditor,
      }),
    );

    return mapAtomCommandResult(result, () => editor);
  };
}
