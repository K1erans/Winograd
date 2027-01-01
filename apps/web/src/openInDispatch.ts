import {
  mapAtomCommandResult,
  type AtomCommandOptions,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type CustomOpenProfile,
  type CustomOpenProfileId,
  dedupeCustomOpenProfiles,
} from "@t3tools/contracts/customOpenProfile";
import { buildRemoteOpenUrl, EditorId, type LaunchEditorInput } from "@t3tools/contracts/editor";
import type {
  DesktopLocalLauncherBridge,
  DesktopLocalLauncherResult,
  DesktopLocalMirrorBridge,
  DesktopLocalMirrorOpenProgress,
  DesktopLocalMirrorOpenWorkspaceInput,
} from "@t3tools/contracts/ipc";
import type { LocalMirrorSafetyValveSummary } from "@t3tools/contracts/localMirror";
import { joinPath, parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { relativePathWithinWorkspace } from "@t3tools/shared/localMirrorPath";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type MarkedText, withI18nMessage } from "@t3tools/client-runtime/errors";
import { getMessages, type M, mSource, msg } from "gt-react";

import { toastManager } from "./components/ui/toast";
import { useClientSettings } from "./hooks/useSettings";
import { randomUUID } from "./lib/utils";
import * as RO from "./remoteOpen";
import {
  requestLocalMirrorSafetyValveDecision,
  type LocalMirrorSafetyValveDecision,
} from "./state/localMirrorStatus";
import { readEnvironmentScope, useEnvironmentScope } from "./state/session";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";

export type OpenInDispatchTransport = "auto" | "local-mirror" | "remote-ssh" | "desktop-local";

type Unavail =
  | "no-environment"
  | "unresolved"
  | "unauthorized"
  | "no-route"
  | "server-upgrade-required"
  | "desktop-required";

export type OpenInDispatchMode =
  | { readonly kind: "local-exec" | "local-mirror" | "desktop-local" }
  | { readonly kind: "remote-ssh"; readonly host: RO.RemoteOpenHost }
  | { readonly kind: "unavailable"; readonly reason: Unavail };

export interface ResolveOpenInDispatchModeInput {
  readonly environmentId: EnvironmentId | null;
  readonly remoteOpen: RO.RemoteOpenResolution;
  readonly canOperateHost: boolean;
  readonly canReadRemoteFiles?: boolean | undefined;
  readonly serverSupportsLocalMirror?: boolean | undefined;
  readonly hasDesktopLocalMirror?: boolean | undefined;
  readonly hasDesktopLocalLauncher?: boolean | undefined;
  readonly preferSshOpen?: boolean | undefined;
  readonly transport?: OpenInDispatchTransport | undefined;
}

export class OpenInEnvironmentRequiredError extends Schema.TaggedError<OpenInEnvironmentRequiredError>()(
  "OpenInEnvironmentRequiredError",
  { targetPath: Schema.String },
) {
  get i18nMessage(): MarkedText {
    return [
      msg`Cannot open ${{ targetPath: this.targetPath }} because no environment is selected.`,
    ];
  }

  override get message() {
    return mSource(this.i18nMessage[0]!);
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
  get i18nMessage(): MarkedText {
    const targetPath = this.targetPath;

    const msgs = {
      "server-upgrade-required": msg(
        "Update Winograd server on this environment to enable Open Locally.",
      ),
      "desktop-required": msg("Open Locally requires Winograd Desktop."),
      unresolved: msg`Cannot open ${{ targetPath }} before the environment connection is resolved.`,
      "no-route": msg`Cannot open ${{ targetPath }} because no open route is available.`,
    } as const;

    return [msgs[this.reason]];
  }

  override get message() {
    return mSource(this.i18nMessage[0]!);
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
  get i18nMessage(): MarkedText | undefined {
    const { targetPath, editor, detail } = this;
    if (detail !== undefined) return undefined;
    return [
      editor === undefined
        ? msg`Failed to open ${{ targetPath }}.`
        : msg`Failed to open ${{ targetPath }} in ${{ editor }}.`,
    ];
  }

  override get message() {
    return this.detail ?? mSource(this.i18nMessage![0]!);
  }
}

export type OpenInDispatchError =
  | OpenInEnvironmentRequiredError
  | OpenInDispatchUnavailableError
  | OpenInDispatchFailedError
  | EnvironmentAuthorizationError;

type ReqBase = {
  readonly targetPath: string;
  readonly isFile?: boolean | undefined;
  readonly projectRoot?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  /** The path is a file name as written; a trailing `:number` is not a position. */
  readonly exactPath?: boolean | undefined;
};

export type OpenInDispatchRequest =
  | (ReqBase & {
      readonly action: "open-editor";
      readonly editor: EditorId;
      readonly reveal?: boolean | undefined;
      readonly transport?: OpenInDispatchTransport | undefined;
    })
  | (ReqBase & {
      readonly action: "open-profile";
      readonly profileId: CustomOpenProfileId;
      readonly transport?: "desktop-local" | "local-mirror" | undefined;
    })
  | (ReqBase & {
      readonly action: "open-terminal" | "copy-local-path";
      readonly transport?: "desktop-local" | "local-mirror" | undefined;
    });

export interface OpenInDispatchExecutor<ServerError = unknown> {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel?: string | null;
  readonly remoteOpen: RO.RemoteOpenResolution;
  readonly checkHostScope: (id: EnvironmentId) => boolean;
  readonly checkReadRemoteFilesScope?: (id: EnvironmentId) => boolean;
  readonly serverSupportsLocalMirror?: boolean | undefined;
  readonly preferSshOpen?: boolean;
  readonly openInServerEditor: (p: {
    readonly environmentId: EnvironmentId;
    readonly input: LaunchEditorInput;
  }) => Promise<AtomCommandResult<void, ServerError>>;
  readonly openRemoteUrl: (url: string) => Promise<boolean>;
  readonly desktopLocalLauncher?: DesktopLocalLauncherBridge | undefined;
  readonly desktopLocalMirror?: DesktopLocalMirrorBridge | undefined;
  readonly onSafetyValveExceeded?: (i: {
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string | null;
    readonly workspaceRoot: string;
    readonly safetyValve: LocalMirrorSafetyValveSummary;
    readonly excludedDirectories: readonly string[];
  }) => Promise<LocalMirrorSafetyValveDecision>;
}

export const formatLaunchGateProgressDescription = (
  p: DesktopLocalMirrorOpenProgress,
  m: M = mSource,
) => {
  const seconds = p.etaMs !== null && p.etaMs > 0 ? Math.max(1, Math.round(p.etaMs / 1000)) : null;

  return m(
    p.totalFiles > 0 && seconds !== null
      ? msg`${{ completed: p.completedFiles }} / ${{ total: p.totalFiles }} files · ~${{ seconds }}s remaining`
      : seconds !== null
        ? msg`~${{ seconds }}s remaining`
        : p.totalFiles > 0
          ? msg`${{ completed: p.completedFiles }} / ${{ total: p.totalFiles }} files`
          : msg("Preparing workspace files…"),
  );
};

const DONE_PHASES = new Set(["launching", "complete", "cancelled", "error"]);

export function attachLocalMirrorLaunchProgress(input: {
  readonly mirror: DesktopLocalMirrorBridge;
  readonly openSessionId: string;
  readonly toastApi?: Pick<typeof toastManager, "add" | "update" | "close">;
}) {
  if (!input.mirror.onOpenProgress) return { dispose: () => undefined };
  const api = input.toastApi ?? toastManager;
  let toastId: ReturnType<typeof toastManager.add> | null = null;
  const sid = { openSessionId: input.openSessionId };
  let m: M = mSource;
  void getMessages().then((resolved) => {
    m = resolved;
  });

  const close = () => {
    if (toastId !== null) api.close(toastId);
    toastId = null;
  };

  const onCancel = () => void input.mirror.cancelOpenWorkspace?.(sid);
  const onOpenNow = () => void input.mirror.openWorkspaceNow?.(sid);

  const unsub = input.mirror.onOpenProgress((p) => {
    if (p.openSessionId !== input.openSessionId) return;

    if (DONE_PHASES.has(p.phase)) return close();

    if (!p.showProgressUi) return;

    const opts: Parameters<typeof toastManager.add>[0] = {
      type: "loading",
      title: m(msg("Opening workspace locally…")),
      description: formatLaunchGateProgressDescription(p, m),
      timeout: 0,
      data: {
        actionLayout: "stacked-end",
        secondaryActionProps: { children: m(msg("Cancel")), onClick: onCancel },
        onClose: onCancel,
      },
      ...(p.canOpenNow && { actionProps: { children: m(msg("Open now")), onClick: onOpenNow } }),
    };

    toastId = toastId === null ? api.add(opts) : (api.update(toastId, opts), toastId);
  });

  return { dispose: () => (unsub(), close()) };
}

export function resolveOpenInDispatchMode(i: ResolveOpenInDispatchModeInput): OpenInDispatchMode {
  const t = i.transport ?? "auto";
  const u = (reason: Unavail): OpenInDispatchMode => ({ kind: "unavailable", reason });
  const st = i.remoteOpen.state;
  const ssh = st.mode === "remote-links" ? ({ kind: "remote-ssh", host: st.host } as const) : null;
  const fb = (r: Unavail) => (t !== "local-mirror" && ssh ? ssh : u(r));

  if (t === "desktop-local")
    return i.hasDesktopLocalLauncher ? { kind: "desktop-local" } : u("no-route");

  if (i.environmentId === null) return u("no-environment");

  if (!i.remoteOpen.isResolved) return u("unresolved");

  if (t === "remote-ssh") return ssh ?? u("no-route");

  if (st.mode === "local-exec")
    return i.canOperateHost ? { kind: "local-exec" } : u("unauthorized");

  if (t === "auto" && i.preferSshOpen && ssh) return ssh;

  return i.hasDesktopLocalMirror && i.hasDesktopLocalLauncher
    ? i.serverSupportsLocalMirror === true
      ? i.canReadRemoteFiles === false
        ? fb("unauthorized")
        : { kind: "local-mirror" }
      : i.serverSupportsLocalMirror === false
        ? fb("server-upgrade-required")
        : u("unresolved")
    : i.hasDesktopLocalMirror === false
      ? fb("desktop-required")
      : (ssh ?? u("no-route"));
}

export const resolveOpenInAvailableEditors = (i: {
  readonly mode: OpenInDispatchMode;
  readonly serverAvailableEditors: ReadonlyArray<EditorId>;
  readonly remoteCapableEditors: ReadonlyArray<EditorId>;
  readonly desktopLocalEditors?: ReadonlyArray<EditorId>;
  readonly includeWhenUnauthorized?: boolean;
}): ReadonlyArray<EditorId> =>
  i.mode.kind === "local-exec" ||
  (i.mode.kind === "unavailable" && i.mode.reason === "unauthorized" && i.includeWhenUnauthorized)
    ? i.serverAvailableEditors
    : i.mode.kind === "remote-ssh"
      ? i.remoteCapableEditors
      : i.mode.kind === "desktop-local" || i.mode.kind === "local-mirror"
        ? (i.desktopLocalEditors ?? [])
        : [];

export const resolveAvailableCustomOpenProfiles = (i: {
  readonly mode: OpenInDispatchMode;
  readonly hasDesktopLocalLauncher: boolean;
  readonly customProfiles: ReadonlyArray<CustomOpenProfile>;
}): ReadonlyArray<CustomOpenProfile> =>
  i.hasDesktopLocalLauncher &&
  (i.mode.kind === "local-exec" ||
    i.mode.kind === "desktop-local" ||
    i.mode.kind === "local-mirror")
    ? dedupeCustomOpenProfiles(i.customProfiles)
    : [];

const parseTarget = (raw: string, splitPlain = true) => {
  const uri = /^file:\/\//iu.test(raw) ? parseFileUrlHref(raw) : null;

  const sp = uri
    ? splitFilePathPosition("", uri.hash)
    : splitPlain
      ? splitFilePathPosition(raw)
      : { path: raw };

  const hasPos = uri !== null || sp.line !== undefined || sp.column !== undefined;

  const pos = {
    ...(sp.line !== undefined && { line: sp.line }),
    ...(sp.column !== undefined && { column: sp.column }),
  };

  return {
    path: uri ? safeDecodeURIComponent(uri.path) : sp.path,
    position: hasPos ? pos : undefined,
  };
};

const fail = <E>(error: E): AsyncResult.Failure<never, E> => AsyncResult.failure(Cause.fail(error));

const failUnavail = (
  targetPath: string,
  reason: "unresolved" | "no-route" | "server-upgrade-required" | "desktop-required",
) => fail(new OpenInDispatchUnavailableError({ targetPath, reason }));

const failDispatch = (targetPath: string, editor?: EditorId, detail?: string) =>
  fail(new OpenInDispatchFailedError({ targetPath, editor, detail }));

async function materializeRemoteTarget<ServerError>(
  ex: OpenInDispatchExecutor<ServerError>,
  req: OpenInDispatchRequest,
  parsedPath: string,
): Promise<string | AsyncResult.Failure<never, OpenInDispatchError>> {
  const { environmentId, desktopLocalMirror: mirror, environmentLabel } = ex;
  const editor = req.action === "open-editor" ? req.editor : undefined;

  if (environmentId === null || !mirror) return failUnavail(req.targetPath, "desktop-required");
  const root = (req.workspaceRoot ?? req.projectRoot)?.trim() ?? "";
  const rel = root ? relativePathWithinWorkspace(root, parsedPath) : null;
  const envLbl = environmentLabel ? { environmentLabel } : {};

  if (req.isFile) {
    if (!root || rel === null)
      return failDispatch(
        req.targetPath,
        editor,
        mSource(msg`Cannot determine workspace-relative path for ${{ path: parsedPath }}.`),
      );

    const res = await mirror.materializeFile({
      environmentId,
      workspaceRoot: root,
      relativePath: rel,
      ...envLbl,
    });

    return res.ok ? res.localPath : failDispatch(req.targetPath, editor, res.message);
  }

  // Reuse enclosing workspace mirror when opening a subfolder instead of creating a nested mirror.
  const workspaceRoot = rel ? root : parsedPath;
  const isTerm = req.action === "open-terminal" || req.action === "copy-local-path";

  const openInput: Types.Mutable<DesktopLocalMirrorOpenWorkspaceInput> = {
    environmentId,
    workspaceRoot,
    ...envLbl,
    ...(editor !== undefined && { editor }),
    ...(req.action === "open-profile" && { isCustomTerminalProfile: true }),
    ...(isTerm && { isTerminal: true }),
  };

  const excluded: string[] = [];

  for (;;) {
    const openSessionId = `local-mirror-open-${randomUUID()}`;
    const progress = attachLocalMirrorLaunchProgress({ mirror, openSessionId });

    const res = await mirror
      .openWorkspace({ ...openInput, openSessionId })
      .finally(() => progress.dispose());

    if (res.ok)
      return rel
        ? joinPath(res.localPath, rel, isWindowsAbsolutePath(res.localPath) ? "\\" : "/")
        : res.localPath;

    if (res.code === "safety-valve-exceeded" && ex.onSafetyValveExceeded) {
      const svArgs = {
        environmentId,
        environmentLabel: environmentLabel ?? null,
        workspaceRoot,
        safetyValve: res.safetyValve,
        excludedDirectories: [...excluded],
      };

      const d = await ex.onSafetyValveExceeded(svArgs);

      if (d.action === "proceed") {
        openInput.proceedDespiteSafetyValve = true;
        continue;
      }

      if (d.action === "exclude-directory") {
        excluded.push(d.directoryPath);
        openInput.filterOverrides = d.nextFilter;
        continue;
      }
    }

    return failDispatch(req.targetPath, editor, res.message);
  }
}

export async function executeOpenInDispatch<ServerError>(
  req: OpenInDispatchRequest,
  ex: OpenInDispatchExecutor<ServerError>,
): Promise<
  AtomCommandResult<
    Exclude<OpenInDispatchMode["kind"], "unavailable">,
    OpenInDispatchError | ServerError
  >
> {
  const parsed = parseTarget(req.targetPath, req.exactPath !== true);

  const canMirror =
    ex.remoteOpen.isResolved &&
    ex.remoteOpen.state.mode !== "local-exec" &&
    ex.serverSupportsLocalMirror === true &&
    ex.desktopLocalMirror !== undefined;

  const mode: OpenInDispatchMode =
    req.action !== "open-editor"
      ? !ex.desktopLocalLauncher
        ? { kind: "unavailable", reason: "no-route" }
        : req.transport !== "desktop-local" && canMirror
          ? { kind: "local-mirror" }
          : { kind: "desktop-local" }
      : resolveOpenInDispatchMode({
          environmentId: ex.environmentId,
          remoteOpen: ex.remoteOpen,
          canOperateHost: ex.environmentId !== null && ex.checkHostScope(ex.environmentId),
          canReadRemoteFiles:
            ex.environmentId !== null
              ? ex.checkReadRemoteFilesScope?.(ex.environmentId)
              : undefined,
          hasDesktopLocalLauncher: ex.desktopLocalLauncher !== undefined,
          hasDesktopLocalMirror: ex.desktopLocalMirror !== undefined ? true : undefined,
          serverSupportsLocalMirror: ex.serverSupportsLocalMirror,
          preferSshOpen: ex.preferSshOpen,
          transport: req.transport,
        });

  if (mode.kind === "unavailable") {
    if (mode.reason === "no-environment")
      return fail(new OpenInEnvironmentRequiredError({ targetPath: req.targetPath }));

    if (mode.reason === "unauthorized") {
      const text =
        req.action === "open-editor" && req.reveal
          ? msg("This connection cannot reveal files on this environment.")
          : msg("This connection cannot open an editor on this environment.");

      return fail(
        withI18nMessage(
          new EnvironmentAuthorizationError({
            requiredScope: AuthOrchestrationOperateScope,
            message: mSource(text),
          }),
          text,
        ),
      );
    }

    return failUnavail(req.targetPath, mode.reason);
  }

  if (mode.kind === "local-mirror" || mode.kind === "desktop-local") {
    let path = parsed.path;

    if (mode.kind === "local-mirror") {
      const mat = await materializeRemoteTarget(ex, req, parsed.path);

      if (!Predicate.isString(mat)) return mat;
      path = mat;
    }

    const l = ex.desktopLocalLauncher!;
    let res: DesktopLocalLauncherResult;

    switch (req.action) {
      case "open-terminal":
        res = await l.openInTerminal({ path });
        break;
      case "copy-local-path":
        res = await l.copyPath(path);
        break;
      case "open-profile":
        res = await l.openProfile({
          path,
          profileId: req.profileId,
          ...(req.isFile !== undefined && { isFile: req.isFile }),
        });
        break;
      case "open-editor":
        res = await l.openPath({
          path,
          editor: req.editor,
          ...(parsed.position !== undefined && { position: parsed.position }),
          ...(mode.kind === "desktop-local" &&
            req.projectRoot !== undefined && { projectRoot: req.projectRoot }),
          ...(req.reveal && { reveal: true }),
        });
    }

    return res.ok
      ? AsyncResult.success(mode.kind)
      : failDispatch(
          req.targetPath,
          req.action === "open-editor" ? req.editor : undefined,
          res.message,
        );
  }

  if (req.action !== "open-editor") return failUnavail(req.targetPath, "no-route");

  if (mode.kind === "remote-ssh") {
    const url = buildRemoteOpenUrl({
      editor: req.editor,
      ...mode.host,
      absolutePath: parsed.path,
      ...(req.isFile !== undefined && { isFile: req.isFile }),
    });

    return url !== undefined && (await ex.openRemoteUrl(url))
      ? AsyncResult.success("remote-ssh")
      : failDispatch(req.targetPath, req.editor);
  }

  const sp = parseTarget(req.targetPath, false);

  const input = {
    cwd: sp.path,
    editor: req.editor,
    ...(sp.position !== undefined ? { position: sp.position } : req.exactPath && { position: {} }),
    ...(req.projectRoot !== undefined && { projectRoot: req.projectRoot }),
    ...(req.reveal && { reveal: true }),
  };

  return mapAtomCommandResult(
    await ex.openInServerEditor({ environmentId: ex.environmentId!, input }),
    () => "local-exec" as const,
  );
}

const desktopBridge = () => (typeof window !== "undefined" ? window.desktopBridge : undefined);

export const createOpenInDispatchExecutor = <ServerError>(i: {
  readonly environmentId: EnvironmentId | null;
  readonly remoteOpen: RO.RemoteOpenResolution;
  readonly preferSshOpen: boolean;
  readonly openInServerEditor: OpenInDispatchExecutor<ServerError>["openInServerEditor"];
}): OpenInDispatchExecutor<ServerError> => ({
  ...i,
  environmentLabel: i.remoteOpen.environmentLabel ?? null,
  checkHostScope: (id) => readEnvironmentScope(id, AuthOrchestrationOperateScope),
  checkReadRemoteFilesScope: (id) => readEnvironmentScope(id, AuthFilesystemReadScope),
  serverSupportsLocalMirror: i.remoteOpen.serverSupportsLocalMirror,
  openRemoteUrl: RO.openRemoteEditorUrl,
  onSafetyValveExceeded: requestLocalMirrorSafetyValveDecision,
  desktopLocalLauncher: desktopBridge()?.localLauncher,
  desktopLocalMirror: desktopBridge()?.localMirror,
});

const resolveBase = (
  environmentId: EnvironmentId | null,
  remoteOpen: RO.RemoteOpenResolution,
  canOperateHost: boolean,
  canReadRemoteFiles: boolean,
) => {
  const b = desktopBridge();

  return {
    environmentId,
    remoteOpen,
    canOperateHost,
    canReadRemoteFiles,
    hasDesktopLocalLauncher: b?.localLauncher !== undefined,
    hasDesktopLocalMirror: b?.localMirror !== undefined,
    serverSupportsLocalMirror: remoteOpen.serverSupportsLocalMirror,
  };
};

export function readOpenInDispatchTargets(
  environmentId: EnvironmentId,
  availableEditors: readonly EditorId[],
  settings: {
    readonly preferSshOpen: boolean;
    readonly customOpenProfiles: ReadonlyArray<CustomOpenProfile>;
  },
) {
  const remoteOpen = RO.readRemoteOpenResolution(environmentId);
  const canOp = readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canRd = readEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const base = resolveBase(environmentId, remoteOpen, canOp, canRd);
  const preferSshOpen = settings.preferSshOpen === true;
  const mode = resolveOpenInDispatchMode({ ...base, preferSshOpen });

  const effectiveEditors = resolveOpenInAvailableEditors({
    mode,
    serverAvailableEditors: availableEditors,
    remoteCapableEditors: RO.readRemoteCapableEditors(),
    desktopLocalEditors: RO.readDesktopLocalEditors(),
    includeWhenUnauthorized: true,
  });

  const availableProfiles = resolveAvailableCustomOpenProfiles({
    mode,
    hasDesktopLocalLauncher: base.hasDesktopLocalLauncher,
    customProfiles: settings.customOpenProfiles,
  });

  return { mode, remoteOpen, preferSshOpen, effectiveEditors, availableProfiles };
}

export function useOpenInDispatch(
  environmentId: EnvironmentId | null,
  options?: string | Omit<AtomCommandOptions, "signal">,
  config?: { readonly transport?: OpenInDispatchTransport },
) {
  const remoteOpen = RO.useRemoteOpenResolution(environmentId);
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canReadRemoteFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const openInServerEditor = useAtomCommand(shellEnvironment.openInEditor, options);
  const preferSshOpen = useClientSettings((s) => s.preferSshOpen) === true;
  const customProfiles = useClientSettings((s) => s.customOpenProfiles);
  const base = resolveBase(environmentId, remoteOpen, canOperateHost, canReadRemoteFiles);
  const mode = resolveOpenInDispatchMode({ ...base, preferSshOpen, transport: config?.transport });

  return {
    mode,
    hasDesktopLocalLauncher: base.hasDesktopLocalLauncher,
    canOpenOverSsh: remoteOpen.isResolved && remoteOpen.state.mode === "remote-links",
    canOpenLocally:
      resolveOpenInDispatchMode({ ...base, transport: "local-mirror" }).kind === "local-mirror",
    remoteCapableEditors: RO.useRemoteCapableEditors(),
    desktopLocalEditors: RO.useDesktopLocalEditors(),
    customProfiles: resolveAvailableCustomOpenProfiles({
      mode,
      hasDesktopLocalLauncher: base.hasDesktopLocalLauncher,
      customProfiles,
    }),
    dispatch: (req: OpenInDispatchRequest) =>
      executeOpenInDispatch(
        req,
        createOpenInDispatchExecutor({
          environmentId,
          remoteOpen,
          preferSshOpen,
          openInServerEditor,
        }),
      ),
  };
}
