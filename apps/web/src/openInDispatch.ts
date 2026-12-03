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
  type DesktopLocalMirrorOpenProgress,
  type DesktopLocalMirrorOpenWorkspaceInput,
  type EnvironmentId,
  type LaunchEditorInput,
  type LocalMirrorSafetyValveSummary,
} from "@t3tools/contracts";
import { joinPath, parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { relativePathWithinWorkspace } from "@t3tools/shared/localMirrorPath";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { toastManager } from "./components/ui/toast";
import { useClientSettings } from "./hooks/useSettings";
import { m } from "./i18n/messages";
import { randomUUID } from "./lib/utils";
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
} from "./state/localMirrorStatus";
import { readEnvironmentScope, useEnvironmentScope } from "./state/session";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";

export type OpenInDispatchTransport = "auto" | "local-mirror" | "remote-ssh" | "desktop-local";

type UnavailReason =
  | "no-environment"
  | "unresolved"
  | "unauthorized"
  | "no-route"
  | "server-upgrade-required"
  | "desktop-required";

export type OpenInDispatchMode =
  | { readonly kind: "local-exec" | "local-mirror" | "desktop-local" }
  | { readonly kind: "remote-ssh"; readonly host: RemoteOpenHost }
  | { readonly kind: "unavailable"; readonly reason: UnavailReason };

export interface ResolveOpenInDispatchModeInput {
  readonly environmentId: EnvironmentId | null;
  readonly remoteOpen: RemoteOpenResolution;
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
  override get message() {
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
  override get message() {
    const msgs = {
      "server-upgrade-required": msg(
        "Update Winograd server on this environment to enable Open Locally.",
      ),
      "desktop-required": msg("Open Locally requires Winograd Desktop."),
      unresolved: msg("Cannot open {targetPath} before the environment connection is resolved.", {
        targetPath: this.targetPath,
      }),
      "no-route": msg("Cannot open {targetPath} because no open route is available.", {
        targetPath: this.targetPath,
      }),
    } as const;

    return m(msgs[this.reason]);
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
  override get message() {
    return (
      this.detail ??
      m(
        this.editor === undefined
          ? msg("Failed to open {targetPath}.", { targetPath: this.targetPath })
          : msg("Failed to open {targetPath} in {editor}.", {
              targetPath: this.targetPath,
              editor: this.editor,
            }),
      )
    );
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
  readonly remoteOpen: RemoteOpenResolution;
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

export function formatLaunchGateProgressDescription(p: DesktopLocalMirrorOpenProgress): string {
  const seconds = p.etaMs !== null && p.etaMs > 0 ? Math.max(1, Math.round(p.etaMs / 1000)) : null;
  const c = { completed: p.completedFiles, total: p.totalFiles };

  return m(
    p.totalFiles > 0 && seconds !== null
      ? msg("{completed} / {total} files · ~{seconds}s remaining", { ...c, seconds })
      : seconds !== null
        ? msg("~{seconds}s remaining", { seconds })
        : p.totalFiles > 0
          ? msg("{completed} / {total} files", c)
          : msg("Preparing workspace files…"),
  );
}

export function attachLocalMirrorLaunchProgress(input: {
  readonly mirror: DesktopLocalMirrorBridge;
  readonly openSessionId: string;
  readonly toastApi?: Pick<typeof toastManager, "add" | "update" | "close">;
}) {
  if (!input.mirror.onOpenProgress) return { dispose: () => undefined };
  const api = input.toastApi ?? toastManager;
  let toastId: ReturnType<typeof toastManager.add> | null = null;
  const sid = { openSessionId: input.openSessionId };

  const close = () => {
    if (toastId !== null) api.close(toastId);
    toastId = null;
  };

  const onCancel = () => void input.mirror.cancelOpenWorkspace?.(sid);

  const unsub = input.mirror.onOpenProgress((p) => {
    if (p.openSessionId !== input.openSessionId) return;

    if (
      p.phase === "launching" ||
      p.phase === "complete" ||
      p.phase === "cancelled" ||
      p.phase === "error"
    )
      return close();

    if (!p.showProgressUi) return;

    const opts: Parameters<typeof toastManager.add>[0] = {
      type: "loading",
      title: m(msg("Opening workspace locally…")),
      description: formatLaunchGateProgressDescription(p),
      timeout: 0,
      data: {
        actionLayout: "stacked-end",
        secondaryActionProps: { children: m(msg("Cancel")), onClick: onCancel },
        onClose: onCancel,
      },
      ...(p.canOpenNow && {
        actionProps: {
          children: m(msg("Open now")),
          onClick: () => void input.mirror.openWorkspaceNow?.(sid),
        },
      }),
    };

    toastId = toastId === null ? api.add(opts) : (api.update(toastId, opts), toastId);
  });

  return {
    dispose: () => {
      unsub();
      close();
    },
  };
}

export function resolveOpenInDispatchMode(i: ResolveOpenInDispatchModeInput): OpenInDispatchMode {
  const t = i.transport ?? "auto";

  if (t === "desktop-local")
    return i.hasDesktopLocalLauncher
      ? { kind: "desktop-local" }
      : { kind: "unavailable", reason: "no-route" };

  if (i.environmentId === null) return { kind: "unavailable", reason: "no-environment" };

  if (!i.remoteOpen.isResolved) return { kind: "unavailable", reason: "unresolved" };

  const ssh =
    i.remoteOpen.state.mode === "remote-links"
      ? ({ kind: "remote-ssh", host: i.remoteOpen.state.host } as const)
      : null;

  if (t === "remote-ssh") return ssh ?? { kind: "unavailable", reason: "no-route" };

  if (i.remoteOpen.state.mode === "local-exec")
    return i.canOperateHost
      ? { kind: "local-exec" }
      : { kind: "unavailable", reason: "unauthorized" };

  if (t === "auto" && i.preferSshOpen && ssh) return ssh;

  const fallback = (reason: UnavailReason): OpenInDispatchMode =>
    t !== "local-mirror" && ssh ? ssh : { kind: "unavailable", reason };

  if (i.hasDesktopLocalMirror && i.hasDesktopLocalLauncher) {
    if (i.serverSupportsLocalMirror === true)
      return i.canReadRemoteFiles === false ? fallback("unauthorized") : { kind: "local-mirror" };

    return i.serverSupportsLocalMirror === false
      ? fallback("server-upgrade-required")
      : { kind: "unavailable", reason: "unresolved" };
  }

  return i.hasDesktopLocalMirror === false
    ? fallback("desktop-required")
    : (ssh ?? { kind: "unavailable", reason: "no-route" });
}

export function resolveOpenInAvailableEditors(i: {
  readonly mode: OpenInDispatchMode;
  readonly serverAvailableEditors: ReadonlyArray<EditorId>;
  readonly remoteCapableEditors: ReadonlyArray<EditorId>;
  readonly desktopLocalEditors?: ReadonlyArray<EditorId>;
  readonly includeWhenUnauthorized?: boolean;
}): ReadonlyArray<EditorId> {
  if (i.mode.kind === "local-exec") return i.serverAvailableEditors;

  if (i.mode.kind === "remote-ssh") return i.remoteCapableEditors;

  if (i.mode.kind === "desktop-local" || i.mode.kind === "local-mirror")
    return i.desktopLocalEditors ?? [];

  return i.mode.kind === "unavailable" &&
    i.mode.reason === "unauthorized" &&
    i.includeWhenUnauthorized
    ? i.serverAvailableEditors
    : [];
}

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

function parseTarget(raw: string, splitPlain = true) {
  const uri = /^file:\/\//iu.test(raw) ? parseFileUrlHref(raw) : null;

  const sp =
    uri !== null
      ? splitFilePathPosition("", uri.hash)
      : splitPlain
        ? splitFilePathPosition(raw)
        : { path: raw };

  const hasPos = uri !== null || sp.line !== undefined || sp.column !== undefined;

  return {
    path: uri !== null ? safeDecodeURIComponent(uri.path) : sp.path,
    position: hasPos
      ? {
          ...(sp.line !== undefined && { line: sp.line }),
          ...(sp.column !== undefined && { column: sp.column }),
        }
      : undefined,
  };
}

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

  if (req.isFile) {
    if (!root || rel === null)
      return failDispatch(
        req.targetPath,
        editor,
        m(msg("Cannot determine workspace-relative path for {path}.", { path: parsedPath })),
      );

    const res = await mirror.materializeFile({
      environmentId,
      workspaceRoot: root,
      relativePath: rel,
      ...(environmentLabel && { environmentLabel }),
    });

    return res.ok ? res.localPath : failDispatch(req.targetPath, editor, res.message);
  }

  // Reuse enclosing workspace mirror when opening a subfolder instead of creating a nested mirror.
  const workspaceRoot = rel ? root : parsedPath;

  const openInput: Types.Mutable<DesktopLocalMirrorOpenWorkspaceInput> = {
    environmentId,
    workspaceRoot,
    ...(environmentLabel && { environmentLabel }),
    ...(editor !== undefined && { editor }),
    ...(req.action === "open-profile" && { isCustomTerminalProfile: true }),
    ...((req.action === "open-terminal" || req.action === "copy-local-path") && {
      isTerminal: true,
    }),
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
      const d = await ex.onSafetyValveExceeded({
        environmentId,
        environmentLabel: environmentLabel ?? null,
        workspaceRoot,
        safetyValve: res.safetyValve,
        excludedDirectories: [...excluded],
      });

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
  request: OpenInDispatchRequest,
  ex: OpenInDispatchExecutor<ServerError>,
): Promise<
  AtomCommandResult<
    Exclude<OpenInDispatchMode["kind"], "unavailable">,
    OpenInDispatchError | ServerError
  >
> {
  const parsed = parseTarget(request.targetPath);

  const mode: OpenInDispatchMode =
    request.action !== "open-editor"
      ? !ex.desktopLocalLauncher
        ? { kind: "unavailable", reason: "no-route" }
        : request.transport !== "desktop-local" &&
            ex.remoteOpen.isResolved &&
            ex.remoteOpen.state.mode !== "local-exec" &&
            ex.serverSupportsLocalMirror === true &&
            ex.desktopLocalMirror !== undefined
          ? { kind: "local-mirror" }
          : { kind: "desktop-local" }
      : resolveOpenInDispatchMode({
          environmentId: ex.environmentId,
          remoteOpen: ex.remoteOpen,
          canOperateHost: ex.environmentId !== null && ex.checkHostScope(ex.environmentId),
          canReadRemoteFiles:
            ex.environmentId !== null && ex.checkReadRemoteFilesScope
              ? ex.checkReadRemoteFilesScope(ex.environmentId)
              : undefined,
          hasDesktopLocalLauncher: ex.desktopLocalLauncher !== undefined,
          hasDesktopLocalMirror: ex.desktopLocalMirror !== undefined ? true : undefined,
          serverSupportsLocalMirror: ex.serverSupportsLocalMirror,
          preferSshOpen: ex.preferSshOpen,
          transport: request.transport,
        });

  if (mode.kind === "unavailable") {
    if (mode.reason === "no-environment")
      return fail(new OpenInEnvironmentRequiredError({ targetPath: request.targetPath }));

    if (mode.reason === "unauthorized")
      return fail(
        new EnvironmentAuthorizationError({
          requiredScope: AuthOrchestrationOperateScope,
          message: m(
            request.action === "open-editor" && request.reveal
              ? msg("This connection cannot reveal files on this environment.")
              : msg("This connection cannot open an editor on this environment."),
          ),
        }),
      );

    return failUnavail(request.targetPath, mode.reason);
  }

  if (mode.kind === "local-mirror" || mode.kind === "desktop-local") {
    let path = parsed.path;

    if (mode.kind === "local-mirror") {
      const mat = await materializeRemoteTarget(ex, request, parsed.path);

      if (!Predicate.isString(mat)) return mat;
      path = mat;
    }

    const l = ex.desktopLocalLauncher!;

    const launch = () => {
      switch (request.action) {
        case "open-terminal":
          return l.openInTerminal({ path });
        case "copy-local-path":
          return l.copyPath(path);
        case "open-profile":
          return l.openProfile({
            path,
            profileId: request.profileId,
            ...(request.isFile !== undefined && { isFile: request.isFile }),
          });
        case "open-editor":
          return l.openPath({
            path,
            editor: request.editor,
            ...(parsed.position !== undefined && { position: parsed.position }),
            ...(mode.kind === "desktop-local" &&
              request.projectRoot !== undefined && { projectRoot: request.projectRoot }),
            ...(request.reveal && { reveal: true }),
          });
      }
    };

    const res = await launch();

    return res.ok
      ? AsyncResult.success(mode.kind)
      : failDispatch(
          request.targetPath,
          request.action === "open-editor" ? request.editor : undefined,
          res.message,
        );
  }

  if (request.action !== "open-editor") return failUnavail(request.targetPath, "no-route");

  if (mode.kind === "remote-ssh") {
    const url = buildRemoteOpenUrl({
      editor: request.editor,
      ...mode.host,
      absolutePath: parsed.path,
      ...(request.isFile !== undefined && { isFile: request.isFile }),
    });

    return url !== undefined && (await ex.openRemoteUrl(url))
      ? AsyncResult.success("remote-ssh")
      : failDispatch(request.targetPath, request.editor);
  }

  const sp = parseTarget(request.targetPath, false);

  return mapAtomCommandResult(
    await ex.openInServerEditor({
      environmentId: ex.environmentId!,
      input: {
        cwd: sp.path,
        editor: request.editor,
        ...(sp.position !== undefined && { position: sp.position }),
        ...(request.projectRoot !== undefined && { projectRoot: request.projectRoot }),
        ...(request.reveal && { reveal: true }),
      },
    }),
    () => "local-exec" as const,
  );
}

const desktopBridge = () => (typeof window !== "undefined" ? window.desktopBridge : undefined);

export const createOpenInDispatchExecutor = <ServerError>(i: {
  readonly environmentId: EnvironmentId | null;
  readonly remoteOpen: RemoteOpenResolution;
  readonly preferSshOpen: boolean;
  readonly openInServerEditor: OpenInDispatchExecutor<ServerError>["openInServerEditor"];
}): OpenInDispatchExecutor<ServerError> => ({
  ...i,
  environmentLabel: i.remoteOpen.environmentLabel ?? null,
  checkHostScope: (id) => readEnvironmentScope(id, AuthOrchestrationOperateScope),
  checkReadRemoteFilesScope: (id) => readEnvironmentScope(id, AuthFilesystemReadScope),
  serverSupportsLocalMirror: i.remoteOpen.serverSupportsLocalMirror,
  openRemoteUrl: openRemoteEditorUrl,
  onSafetyValveExceeded: requestLocalMirrorSafetyValveDecision,
  desktopLocalLauncher: desktopBridge()?.localLauncher,
  desktopLocalMirror: desktopBridge()?.localMirror,
});

export function useOpenInDispatch(
  environmentId: EnvironmentId | null,
  options?: string | Omit<AtomCommandOptions, "signal">,
  config?: { readonly transport?: OpenInDispatchTransport },
) {
  const remoteOpen = useRemoteOpenResolution(environmentId);
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canReadRemoteFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const openInServerEditor = useAtomCommand(shellEnvironment.openInEditor, options);
  const hasDesktopLocalLauncher = desktopBridge()?.localLauncher !== undefined;
  const preferSshOpen = useClientSettings((s) => s.preferSshOpen) === true;
  const configuredProfiles = useClientSettings((s) => s.customOpenProfiles);

  const base = {
    environmentId,
    remoteOpen,
    canOperateHost,
    canReadRemoteFiles,
    hasDesktopLocalLauncher,
    hasDesktopLocalMirror: desktopBridge()?.localMirror !== undefined,
    serverSupportsLocalMirror: remoteOpen.serverSupportsLocalMirror,
  };

  const mode = resolveOpenInDispatchMode({ ...base, preferSshOpen, transport: config?.transport });

  return {
    mode,
    hasDesktopLocalLauncher,
    canOpenOverSsh: remoteOpen.isResolved && remoteOpen.state.mode === "remote-links",
    canOpenLocally:
      resolveOpenInDispatchMode({ ...base, transport: "local-mirror" }).kind === "local-mirror",
    remoteCapableEditors: useRemoteCapableEditors(),
    desktopLocalEditors: useDesktopLocalEditors(),
    customProfiles: resolveAvailableCustomOpenProfiles({
      mode,
      hasDesktopLocalLauncher,
      customProfiles: configuredProfiles,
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
