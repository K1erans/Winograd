import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemWriteScope,
  AuthSettingsWriteScope,
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES,
  type DesktopLocalMirrorConflictDiffResult,
  type DesktopLocalMirrorConflictResolutionAction,
  type DesktopLocalMirrorFileStatus,
  type DesktopLocalMirrorWorkspaceConflict,
  type DesktopLocalMirrorWorkspaceStatus,
  type EditorId,
  type EnvironmentId,
  type LocalMirrorSkippedLargeFile,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { addDirectoryExclusionGlob } from "@t3tools/shared/localMirrorFilter";
import { relativePathWithinWorkspace } from "@t3tools/shared/localMirrorPath";
import { fileDisplayName } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { Predicate } from "effect";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ClipboardCopyIcon,
  CloudOffIcon,
  CopyIcon,
  DownloadIcon,
  FileDiffIcon,
  FileWarningIcon,
  FolderMinusIcon,
  FolderOpenIcon,
  FolderSyncIcon,
  HardDriveIcon,
  LockIcon,
  PauseIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  SquareArrowOutUpRightIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { editorLabelForPlatform } from "../../editorLabels";
import { usePreferredEditor } from "../../editorPreferences";
import { announce } from "../../lib/announce";
import { useOpenInDispatch } from "../../openInDispatch";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironment, useEnvironments } from "../../state/environments";
import {
  copyLocalMirrorPath,
  downloadSkippedLocalMirrorFile,
  findLocalMirror,
  normalizeWorkspaceRoot,
  readLocalMirrorSafetyValveState,
  removeLocalMirror,
  respondToLocalMirrorSafetyValve,
  subscribeLocalMirrorSafetyValveHost,
  useLocalMirrorSnapshot,
  useLocalMirrorWorkspaceStatus,
} from "../../state/localMirrorStatus";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { ComposerBanner } from "../chat/ComposerBanner";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteSubmenuItem,
} from "../CommandPalette.logic";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { MenuItem, MenuItemLabel, MenuSeparator } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export const LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT = "t3-local-mirror-focus-conflicts" as const;

type FocusDetail = { readonly environmentId: EnvironmentId; readonly workspaceRoot: string };

type BadgeVariant = "outline" | "error" | "warning" | "secondary" | "info" | "success";

type Presentation = readonly [BadgeVariant, typeof CheckIcon, string, string, boolean?];

function focusConflicts(detail: FocusDetail) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, { detail }));
  document
    .querySelector<HTMLElement>('[data-slot="local-mirror-conflict-panel"]')
    ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function presentStatus(
  mirror: DesktopLocalMirrorWorkspaceStatus | null,
  fileStatus: DesktopLocalMirrorFileStatus | null,
  writeDenied: boolean,
  gt: ReturnType<typeof useGT>,
  compact = false,
): Presentation | null {
  const active = mirror ?? fileStatus;

  if (!active) return null;
  const pending = active.pendingLocalChanges ?? 0;
  const conflicts = mirror ? mirror.conflicts.length : fileStatus?.state === "conflict" ? 1 : 0;

  if (active.state === "halted" || mirror?.circuitBreaker != null)
    return [
      "error",
      ShieldAlertIcon,
      gt("Halted"),
      gt("Local Mirror sync halted by safety breaker."),
      true,
    ];

  if (conflicts > 0 || active.state === "conflict")
    return [
      "warning",
      AlertTriangleIcon,
      gt("{count, plural, one {{count} conflict} other {{count} conflicts}}", {
        count: Math.max(1, conflicts),
      }),
      gt("Click to review and resolve Local Mirror conflicts."),
      true,
    ];

  if (active.state === "paused")
    return ["secondary", PauseIcon, gt("Paused"), gt("Local Mirror sync is paused.")];

  if (active.state === "disconnected")
    return [
      "warning",
      CloudOffIcon,
      pending > 0 && !compact ? gt("Disconnected · Pending sync") : gt("Disconnected"),
      gt("Local files remain editable offline and sync on reconnect."),
    ];

  if (active.state === "error")
    return [
      "error",
      AlertTriangleIcon,
      gt("Sync error"),
      active.lastError ?? gt("Local Mirror sync error."),
    ];

  if (active.state === "syncing")
    return [
      "info",
      RefreshCwIcon,
      !compact && mirror?.totalFiles
        ? gt("Syncing {completed}/{total}", {
            completed: mirror.syncedFiles,
            total: mirror.totalFiles,
          })
        : gt("Syncing"),
      gt("Syncing Local Mirror files."),
    ];

  if (active.readOnly || writeDenied)
    return [
      "secondary",
      LockIcon,
      compact ? gt("Read-only") : gt("Read-only access"),
      gt("Remote changes sync locally; local edits are not pushed."),
    ];

  return ["success", CheckIcon, gt("Synced"), gt("Local Mirror synced.")];
}

export function describeMirrorBadge(
  mirror: DesktopLocalMirrorWorkspaceStatus | null,
  gt: ReturnType<typeof useGT>,
  dirty = false,
): readonly [BadgeVariant, string] {
  const p = presentStatus(mirror, null, false, gt, true);

  if (!p) return ["outline", gt("Cached")];

  return p[0] === "success" && dirty ? ["warning", gt("Pending sync")] : [p[0], p[2]];
}

export function LocalMirrorStatusBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly targetPath: string | null;
  readonly workspaceRoot: string | null;
  readonly isFile: boolean;
}) {
  const gt = useGT();
  const writeDenied = useEnvironmentScopeDenied(props.environmentId, AuthFilesystemWriteScope);
  const { mirrors, files } = useLocalMirrorSnapshot();

  const root = props.targetPath
    ? props.workspaceRoot || (!props.isFile ? props.targetPath : null)
    : null;

  const mirror = findLocalMirror(mirrors, props.environmentId, root);

  const rel =
    props.targetPath && props.isFile && root
      ? relativePathWithinWorkspace(root, props.targetPath)
      : null;

  const fileStatus =
    rel === null
      ? null
      : (files.find(
          (f) =>
            f.environmentId === props.environmentId &&
            f.workspaceRoot === root &&
            f.relativePath === rel,
        ) ?? null);

  const p = presentStatus(mirror, fileStatus, writeDenied, gt);

  if (!p) return null;
  const [variant, Icon, label, tooltip, clickable] = p;
  const targetRoot = mirror?.workspaceRoot ?? fileStatus?.workspaceRoot ?? props.workspaceRoot;

  const btn =
    clickable && targetRoot ? (
      <button
        type="button"
        onClick={() =>
          focusConflicts({ environmentId: props.environmentId, workspaceRoot: targetRoot })
        }
      />
    ) : undefined;

  return (
    <SharedTooltipTrigger
      label={tooltip}
      render={
        <Badge {...(btn && { render: btn })} size="sm" variant={variant}>
          <Icon aria-hidden="true" />
          <span>{label}</span>
        </Badge>
      }
    />
  );
}

export function LocalMirrorDropdownItems({
  mirror,
  density = "default",
}: {
  readonly mirror: DesktopLocalMirrorWorkspaceStatus;
  readonly density?: "default" | "touch";
}) {
  const gt = useGT();
  const fmLabel = editorLabelForPlatform("file-manager", navigator.platform, useMessages());
  const isPaused = mirror.state === "paused";
  const id = { environmentId: mirror.environmentId, workspaceRoot: mirror.workspaceRoot };

  const onPause = () => {
    const b = window.desktopBridge?.localMirror;
    void (isPaused ? b?.resumeMirror?.(id) : b?.pauseMirror?.(id))?.then(() =>
      announce(isPaused ? gt("Resumed Local Mirror sync") : gt("Paused Local Mirror sync")),
    );
  };

  return (
    <>
      <MenuSeparator />
      {(mirror.conflicts.length > 0 || mirror.circuitBreaker != null) && (
        <MenuItem density={density} onClick={() => focusConflicts(id)}>
          <AlertTriangleIcon aria-hidden="true" className="text-warning-foreground" />
          <MenuItemLabel>
            {mirror.conflicts.length > 0
              ? gt(
                  "{count, plural, one {Resolve {count} conflict} other {Resolve {count} conflicts}}",
                  { count: mirror.conflicts.length },
                )
              : gt("Review halted mirror")}
          </MenuItemLabel>
        </MenuItem>
      )}
      <MenuItem
        density={density}
        onClick={() =>
          void window.desktopBridge?.localLauncher?.openPath({
            path: mirror.localPath,
            editor: "file-manager",
            reveal: true,
          })
        }
      >
        <FolderOpenIcon aria-hidden="true" className="text-muted-foreground" />
        <MenuItemLabel>
          <T>
            Reveal in <Var>{fmLabel}</Var>
          </T>
        </MenuItemLabel>
      </MenuItem>
      <MenuItem
        density={density}
        onClick={() =>
          void copyLocalMirrorPath(mirror.localPath).then(() => announce(gt("Copied local path")))
        }
      >
        <CopyIcon aria-hidden="true" className="text-muted-foreground" />
        <MenuItemLabel>
          <T>Copy Local Path</T>
        </MenuItemLabel>
      </MenuItem>
      <MenuItem density={density} onClick={onPause}>
        {isPaused ? (
          <PlayIcon aria-hidden="true" className="text-muted-foreground" />
        ) : (
          <PauseIcon aria-hidden="true" className="text-muted-foreground" />
        )}
        <MenuItemLabel>{isPaused ? <T>Resume Sync</T> : <T>Pause Sync</T>}</MenuItemLabel>
      </MenuItem>
      <MenuItem
        density={density}
        variant="destructive"
        onClick={() =>
          void removeLocalMirror({
            ...id,
            pendingLocalChanges: mirror.pendingLocalChanges ?? 0,
            conflictCount: mirror.conflicts.length,
          })
        }
      >
        <Trash2Icon aria-hidden="true" />
        <MenuItemLabel>
          <T>Stop &amp; Remove Mirror</T>
        </MenuItemLabel>
      </MenuItem>
    </>
  );
}

export function LocalMirrorSkippedFilesControl({
  environmentId,
  environmentLabel,
  workspaceRoot,
  skippedFiles,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | null;
  readonly workspaceRoot: string;
  readonly skippedFiles: readonly LocalMirrorSkippedLargeFile[];
}) {
  const gt = useGT();
  const [downloading, setDownloading] = useState<string | null>(null);

  if (skippedFiles.length === 0) return null;

  const triggerAria = gt(
    "{count, plural, one {# large file skipped} other {# large files skipped}}",
    { count: skippedFiles.length },
  );

  const dl = (relativePath: string) => {
    if (downloading !== null) return;
    setDownloading(relativePath);
    void downloadSkippedLocalMirrorFile({
      environmentId,
      workspaceRoot,
      relativePath,
      ...(environmentLabel && { environmentLabel }),
    }).finally(() => setDownloading(null));
  };

  return (
    <Popover>
      <PopoverTrigger
        render={<Button type="button" size="xs" variant="ghost" aria-label={triggerAria} />}
      >
        <FileWarningIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span className="text-xs text-muted-foreground">
          {gt("{count} >10 MB", { count: skippedFiles.length })}
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" padding="compact" width="md">
        <div className="space-y-2">
          <PopoverTitle>
            <T>Skipped large files</T>
          </PopoverTitle>
          <p className="text-xs text-muted-foreground">
            <T>
              Files over 10 MB are skipped during bulk Local Mirror sync. Download individual files
              on demand up to 100 MB.
            </T>
          </p>
          <ul className="max-h-64 divide-y divide-border/60 overflow-y-auto rounded-md border border-border/70">
            {skippedFiles.map((file) => {
              const tooLarge = file.sizeBytes > LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES;

              return (
                <li
                  key={file.relativePath}
                  className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-foreground">{file.relativePath}</div>
                    <div className="text-muted-foreground">
                      {tooLarge
                        ? gt("{size} · Over 100 MB limit", { size: formatBytes(file.sizeBytes) })
                        : formatBytes(file.sizeBytes)}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={tooLarge || downloading !== null}
                    onClick={() => dl(file.relativePath)}
                  >
                    {downloading === file.relativePath ? (
                      <Spinner />
                    ) : (
                      <DownloadIcon aria-hidden="true" className="size-3.5" />
                    )}
                    <T>Download</T>
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

const diffLineClass = (l: string) =>
  l.startsWith("+") && !l.startsWith("+++")
    ? "bg-success/12 text-success-foreground"
    : l.startsWith("-") && !l.startsWith("---")
      ? "bg-destructive/12 text-destructive-foreground"
      : l.startsWith("@@")
        ? "text-info-foreground"
        : "text-foreground";

export function LocalMirrorConflictPanel({
  environmentId,
  workspaceRoot,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string | null;
}) {
  const gt = useGT();
  const [mirrorStatus, setMirrorStatus] = useState<DesktopLocalMirrorWorkspaceStatus | null>(null);
  const [expanded, setExpanded] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [diffModal, setDiffModal] = useState<{
    readonly conflict: DesktopLocalMirrorWorkspaceConflict;
    readonly loading: boolean;
    readonly result: DesktopLocalMirrorConflictDiffResult | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Desktop IPC mirror status and focus-conflicts event for active workspace
  useEffect(() => {
    const onFocus = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      // SAFETY: LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT carries FocusDetail.
      const d = event.detail as FocusDetail | undefined;

      if (d?.environmentId === environmentId && d.workspaceRoot === workspaceRoot)
        setExpanded(true);
    };

    window.addEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, onFocus);
    const lm = window.desktopBridge?.localMirror;

    if (!lm || !workspaceRoot?.trim())
      return () => window.removeEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, onFocus);
    let [cancelled, pushed] = [false, false];

    const unsub = lm.onMirrorStateChange((mirrors) => {
      if (cancelled) return;
      pushed = true;
      setMirrorStatus(findLocalMirror(mirrors, environmentId, workspaceRoot));
    });

    void lm
      .getMirrorState({ environmentId, workspaceRoot })
      .then((s) => !cancelled && !pushed && setMirrorStatus(s))
      .catch(() => undefined);

    return () => {
      cancelled = true;
      unsub();
      window.removeEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, onFocus);
    };
  }, [environmentId, workspaceRoot]);

  const active = mirrorStatus
    ? findLocalMirror([mirrorStatus], environmentId, workspaceRoot)
    : null;

  const conflicts = active?.conflicts ?? [];
  const breaker = active?.circuitBreaker ?? null;

  if (!workspaceRoot || (conflicts.length === 0 && breaker === null)) return null;

  const reasonLabel: Record<DesktopLocalMirrorWorkspaceConflict["reason"], string> = {
    "modify-delete-local": gt("Deleted remotely"),
    "modify-delete-remote": gt("Deleted locally"),
    "type-mismatch": gt("Type mismatch"),
    "divergent-edit": gt("Divergent edit"),
    "case-conflict": gt("Case conflict"),
    "nfc-collision": gt("Unicode collision"),
  };

  const id = { environmentId, workspaceRoot };
  const lm = window.desktopBridge?.localMirror;

  const runAction = async (
    key: string,
    work: () =>
      | Promise<{ readonly ok: boolean; readonly message?: string } | undefined>
      | undefined,
    onOk?: () => void,
  ) => {
    setBusyKey(key);
    setErrorMessage(null);
    const res = await work();
    setBusyKey(null);

    if (res && !res.ok) setErrorMessage(res.message ?? "");
    else if (res?.ok) onOk?.();
  };

  const renderActions = (c: DesktopLocalMirrorWorkspaceConflict) => {
    const md = c.reason.startsWith("modify-delete");
    const busy = busyKey === c.relativePath;

    const act = (action: DesktopLocalMirrorConflictResolutionAction) =>
      void runAction(
        c.relativePath,
        () => lm?.resolveConflict?.({ ...id, relativePath: c.relativePath, action }),
        () => diffModal?.conflict.relativePath === c.relativePath && setDiffModal(null),
      );

    return (
      <>
        <Button
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => act(md ? "keep-modified" : "keep-local")}
        >
          {md ? <T>Keep Modified</T> : <T>Keep Local</T>}
        </Button>
        <Button
          size="xs"
          variant={md ? "destructive-outline" : "outline"}
          disabled={busy}
          onClick={() => act(md ? "confirm-delete" : "keep-remote")}
        >
          {md ? <T>Confirm Delete</T> : <T>Keep Remote</T>}
        </Button>
      </>
    );
  };

  const breakerPct =
    breaker && Number.isFinite(breaker.ratio)
      ? Math.max(0, Math.min(100, Math.round(breaker.ratio * 100)))
      : 0;

  return (
    <div className="mb-1.5 flex flex-col gap-1.5" data-slot="local-mirror-conflict-panel">
      {breaker !== null && (
        <ComposerBanner.Root variant="error" detached density="comfortable" role="alert">
          <ComposerBanner.Row layout="wrap-actions">
            <ComposerBanner.Icon>
              <ShieldAlertIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content className="flex-wrap">
              <span className="font-medium">
                {breaker.kind === "root-emptied" ? (
                  breaker.direction === "local-to-remote" ? (
                    <T>Local Mirror halted: local workspace became empty</T>
                  ) : (
                    <T>Local Mirror halted: remote workspace became empty</T>
                  )
                ) : (
                  <T>
                    Local Mirror paused: <Var>{breaker.deletedFileCount}</Var> of{" "}
                    <Var>{breaker.ancestorFileCount}</Var> files (<Var>{breakerPct}</Var>%) deleted
                    locally
                  </T>
                )}
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <Button
                size="xs"
                variant="outline"
                disabled={busyKey === "breaker"}
                onClick={() => void runAction("breaker", () => lm?.abortMassDelete?.(id))}
              >
                {breaker.direction === "local-to-remote" ? (
                  <T>Restore from Remote</T>
                ) : (
                  <T>Keep Local Files</T>
                )}
              </Button>
              <Button
                size="xs"
                variant="destructive"
                disabled={busyKey === "breaker"}
                onClick={() => void runAction("breaker", () => lm?.confirmMassDelete?.(id))}
              >
                <T>Confirm Delete</T>
              </Button>
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      )}

      {conflicts.length > 0 && (
        <ComposerBanner.Root variant="warning" detached density="comfortable" role="status">
          <ComposerBanner.Row
            render={<button type="button" />}
            aria-expanded={expanded}
            onClick={() => setExpanded((p) => !p)}
          >
            <ComposerBanner.Icon>
              <AlertTriangleIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content>
              <span className="font-medium">
                {gt(
                  "{count, plural, one {Local Mirror: {count} file held in conflict} other {Local Mirror: {count} files held in conflict}}",
                  { count: conflicts.length },
                )}
              </span>
              <span className="truncate text-muted-foreground">
                <T>Other files keep syncing normally</T>
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <ComposerBanner.ToggleIcon expanded={expanded} />
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
          {expanded && (
            <ComposerBanner.Children>
              {conflicts.map((c) => (
                <ComposerBanner.Row key={c.relativePath} layout="wrap-actions">
                  <ComposerBanner.Icon>
                    <FileDiffIcon />
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content className="flex-wrap gap-1.5">
                    <code className="min-w-0 truncate font-mono text-xs">{c.relativePath}</code>
                    <Badge variant="warning" size="sm">
                      {reasonLabel[c.reason]}
                    </Badge>
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busyKey === c.relativePath}
                      onClick={() => {
                        if (!lm?.getConflictDiff) return;
                        setDiffModal({ conflict: c, loading: true, result: null });
                        void lm
                          .getConflictDiff({ ...id, relativePath: c.relativePath })
                          .then((result) => setDiffModal({ conflict: c, loading: false, result }));
                      }}
                    >
                      <T>View Diff</T>
                    </Button>
                    {renderActions(c)}
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              ))}
            </ComposerBanner.Children>
          )}
          {errorMessage !== null && (
            <ComposerBanner.Body className="pt-1 text-destructive-foreground">
              {errorMessage}
            </ComposerBanner.Body>
          )}
        </ComposerBanner.Root>
      )}

      <Dialog open={diffModal !== null} onOpenChange={(o) => !o && setDiffModal(null)}>
        <DialogPopup className="max-w-3xl">
          {diffModal !== null && (
            <>
              <DialogHeader>
                <DialogTitle>
                  <T>
                    Conflict diff: <Var>{diffModal.conflict.relativePath}</Var>
                  </T>
                </DialogTitle>
                <DialogDescription>
                  <T>
                    Stored out-of-tree in Local Mirror metadata. Resolving converges both sides and
                    clears the hold without interrupting running agent turns.
                  </T>
                </DialogDescription>
              </DialogHeader>
              <DialogPanel>
                {diffModal.loading || !diffModal.result?.ok || diffModal.result.isBinary ? (
                  <p
                    className={
                      diffModal.loading || (diffModal.result?.ok && diffModal.result.isBinary)
                        ? "text-muted-foreground text-sm"
                        : "text-destructive-foreground text-sm"
                    }
                  >
                    {diffModal.loading ? (
                      <T>Loading out-of-tree conflict diff…</T>
                    ) : !diffModal.result?.ok ? (
                      (diffModal.result?.message ?? gt("Unable to read conflict diff."))
                    ) : (
                      <T>Binary file conflict. Choose which side to keep.</T>
                    )}
                  </p>
                ) : (
                  <div className="space-y-3">
                    {diffModal.result.unifiedDiff !== null && (
                      <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5">
                        {diffModal.result.unifiedDiff.split("\n").map((line, i) => (
                          <div
                            key={`L${i + 1}:${line}`}
                            className={cn("whitespace-pre px-1", diffLineClass(line))}
                          >
                            {line || " "}
                          </div>
                        ))}
                      </pre>
                    )}
                    {diffModal.result.ancestorExists &&
                      diffModal.result.ancestorContent !== null && (
                        <details className="space-y-1.5">
                          <summary className="cursor-pointer text-xs text-muted-foreground">
                            <T>Common ancestor</T>
                          </summary>
                          <pre className="max-h-48 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5">
                            {diffModal.result.ancestorContent}
                          </pre>
                        </details>
                      )}
                  </div>
                )}
              </DialogPanel>
              <DialogFooter>
                <DialogClose render={<Button size="sm" variant="ghost" />}>
                  <T>Close</T>
                </DialogClose>
                {renderActions(diffModal.conflict)}
              </DialogFooter>
            </>
          )}
        </DialogPopup>
      </Dialog>
    </div>
  );
}

export function LocalMirrorSafetyValveDialogHost() {
  const gt = useGT();
  const [excludingDir, setExcludingDir] = useState<string | null>(null);

  const { request, open } = useSyncExternalStore(
    subscribeLocalMirrorSafetyValveHost,
    readLocalMirrorSafetyValveState,
    readLocalMirrorSafetyValveState,
  );

  const onExclude = async (directoryPath: string) => {
    if (!request || excludingDir !== null) return;
    setExcludingDir(directoryPath);
    const { environmentId, workspaceRoot } = request;
    const settings = readEnvironment(environmentId)?.serverConfig?.settings ?? null;
    const target = normalizeWorkspaceRoot(workspaceRoot.trim());
    const eq = (p: string) => normalizeWorkspaceRoot(p) === target;

    const projectId =
      appAtomRegistry
        .get(environmentProjects.projectsAtom)
        .find(
          (p) =>
            p.environmentId === environmentId &&
            (eq(p.workspaceRoot) || p.trackedFolders?.some((f) => eq(f.path))),
        )?.id ?? null;

    const nextFilter = addDirectoryExclusionGlob(
      settings
        ? resolveProjectSettings(settings, projectId).settings.localMirrorFilter
        : DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
      directoryPath,
    );

    const patch: ServerSettingsPatch =
      projectId !== null
        ? {
            projectSettingsOverrides: {
              [projectId]: {
                ...settings?.projectSettingsOverrides[projectId],
                localMirrorFilter: nextFilter,
              },
            },
          }
        : { localMirrorFilter: nextFilter };

    const persisted =
      readEnvironmentScope(environmentId, AuthSettingsWriteScope) &&
      Predicate.isTagged(
        await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId, input: { patch } },
          { reportFailure: false, reportDefect: false },
        ),
        "Success",
      );

    setExcludingDir(null);

    if (!persisted)
      toastManager.add({
        type: "info",
        title: gt("Excluded {directory} for this open", { directory: directoryPath }),
        description: gt(
          "This connection cannot save project settings, so the exclusion applies to this sync session only.",
        ),
      });
    respondToLocalMirrorSafetyValve(request.id, {
      action: "exclude-directory",
      directoryPath,
      nextFilter,
    });
  };

  const sv = request?.safetyValve;

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (next || request === null) return;
        setExcludingDir(null);
        respondToLocalMirrorSafetyValve(request.id, { action: "cancel" });
      }}
    >
      <AlertDialogPopup className="max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Large workspace detected before Local Mirror sync</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              This workspace has <Var>{sv?.totalFiles.toLocaleString() ?? "0"}</Var> files (
              <Var>{sv ? formatBytes(sv.totalBytes) : ""}</Var>), exceeding the{" "}
              <Var>{sv?.maxFiles.toLocaleString() ?? "25,000"}</Var>-file or{" "}
              <Var>{sv ? formatBytes(sv.maxBytes) : ""}</Var> safety threshold. Exclude heavy
              directories below to keep Local Mirror fast, or proceed anyway.
            </T>
          </AlertDialogDescription>
          {sv && sv.topDirectories.length > 0 && (
            <ul className="mt-2 max-h-60 divide-y divide-border/60 overflow-y-auto rounded-md border border-border/70 bg-muted/20 text-left">
              {sv.topDirectories.map((dir) => (
                <li
                  key={dir.path}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono font-medium text-foreground">
                      {dir.path}/
                    </div>
                    <div className="text-muted-foreground">
                      {gt("{count} files · {size}", {
                        count: dir.fileCount.toLocaleString(),
                        size: formatBytes(dir.totalBytes),
                      })}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={excludingDir !== null}
                    onClick={() => void onExclude(dir.path)}
                  >
                    {excludingDir === dir.path ? (
                      <Spinner />
                    ) : (
                      <FolderMinusIcon aria-hidden="true" className="size-3.5" />
                    )}
                    <T>Exclude directory</T>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter key={request?.id}>
          <AlertDialogClose render={<Button variant="outline" disabled={excludingDir !== null} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            disabled={excludingDir !== null}
            onClick={() =>
              request && respondToLocalMirrorSafetyValve(request.id, { action: "proceed" })
            }
          >
            <T>Proceed anyway</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** Prefix of this submenu's group values; the palette rebuilds them live while it is open. */
export const LOCAL_MIRROR_GROUP_PREFIX = "local-mirrors:";
const pinKey = (id: EnvironmentId, root: string) => `${id}\0${root}`;

const paletteAct = (
  value: string,
  title: string,
  Icon: typeof PinIcon,
  run: () => void | Promise<void>,
  extra?: Partial<CommandPaletteActionItem>,
): CommandPaletteActionItem => ({
  kind: "action",
  value,
  title,
  searchTerms: [],
  icon: <Icon className={ITEM_ICON_CLASS} />,
  run: async () => {
    await run();
  },
  ...extra,
});

export function useCommandPaletteLocalMirrorItems({
  activeWorkspace: ws,
}: {
  readonly activeWorkspace: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
  } | null;
}) {
  const gt = useGT();
  const { mirrors } = useLocalMirrorSnapshot();

  const activeMirror = useLocalMirrorWorkspaceStatus(
    ws?.environmentId ?? null,
    ws?.workspaceRoot ?? null,
  );

  const { environments } = useEnvironments();
  const [pinnedKeys, setPinnedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const openIn = useOpenInDispatch(ws?.environmentId ?? null, "open workspace locally");
  const [preferredEditor] = usePreferredEditor(openIn.desktopLocalEditors);

  const mirrorBridge =
    typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;

  const editor: EditorId = preferredEditor ?? openIn.desktopLocalEditors[0] ?? "file-manager";
  const wsDesc = ws ? { description: fileDisplayName(ws.workspaceRoot) } : undefined;

  const copyToast = async (p: string, title: string) => {
    await copyLocalMirrorPath(p);
    toastManager.add({ type: "success", title });
  };

  const localMirrorActions =
    ws && openIn.canOpenLocally
      ? [
          paletteAct(
            "action:local-mirror:open-workspace",
            gt("Open Workspace Locally"),
            FolderSyncIcon,
            () =>
              void openIn.dispatch({
                action: "open-editor",
                targetPath: ws.workspaceRoot,
                editor,
                isFile: false,
                transport: "local-mirror",
              }),
            { ...wsDesc, searchTerms: ["open locally", "local mirror", "mirror"] },
          ),
          paletteAct(
            "action:local-mirror:copy-workspace-path",
            gt("Copy Local Workspace Path"),
            ClipboardCopyIcon,
            async () => {
              const title = gt("Copied local workspace path");

              if (activeMirror) return copyToast(activeMirror.localPath, title);
              await openIn.dispatch({
                action: "copy-local-path",
                targetPath: ws.workspaceRoot,
                isFile: false,
                transport: "local-mirror",
              });
              toastManager.add({ type: "success", title });
            },
            { ...wsDesc, searchTerms: ["copy local path", "local mirror"] },
          ),
        ]
      : [];

  if (!mirrorBridge || (mirrors.length === 0 && localMirrorActions.length === 0))
    return { localMirrorItem: null, localMirrorActions };

  const toSubmenu = (m: DesktopLocalMirrorWorkspaceStatus): CommandPaletteSubmenuItem => {
    const name = fileDisplayName(m.workspaceRoot);

    const env =
      environments.find((e) => e.environmentId === m.environmentId)?.label ?? m.environmentId;

    const key = pinKey(m.environmentId, m.workspaceRoot);
    const [pinned, paused] = [pinnedKeys.has(key), m.state === "paused"];
    const [, statusText] = describeMirrorBadge(m, gt);
    const id = { environmentId: m.environmentId, workspaceRoot: m.workspaceRoot };

    const togglePin = async () => {
      await mirrorBridge.pinMirror?.({ ...id, pinned: !pinned });
      setPinnedKeys((prev) => {
        const next = new Set(prev);

        if (!pinned) next.add(key);
        else next.delete(key);

        return next;
      });
    };

    return {
      kind: "submenu",
      value: `local-mirror:${m.environmentId}:${m.workspaceRoot}`,
      title: name,
      description: [env, statusText, ...(pinned ? [gt("Pinned")] : [])].join(" · "),
      searchTerms: [name, m.workspaceRoot, env, statusText, "local mirror"],
      icon: <HardDriveIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <HardDriveIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: "local-mirror-actions",
          label: `${name} (${env})`,
          items: [
            paletteAct(
              "local-mirror:open",
              gt("Open", { $context: "verb, opens the local mirror in an editor" }),
              SquareArrowOutUpRightIcon,
              () =>
                void window.desktopBridge?.localLauncher?.openPath({ path: m.localPath, editor }),
            ),
            paletteAct(
              "local-mirror:reveal",
              gt("Reveal", { $context: "verb, reveals local mirror in file manager" }),
              FolderOpenIcon,
              () =>
                void window.desktopBridge?.localLauncher?.openPath({
                  path: m.localPath,
                  editor: "file-manager",
                  reveal: true,
                }),
            ),
            paletteAct("local-mirror:copy", gt("Copy Local Path"), ClipboardCopyIcon, () =>
              copyToast(m.localPath, gt("Copied local path")),
            ),
            paletteAct(
              "local-mirror:pin",
              pinned
                ? gt("Unpin", { $context: "verb, unpins a cached local mirror" })
                : gt("Pin", { $context: "verb, pins a cached local mirror" }),
              pinned ? PinOffIcon : PinIcon,
              togglePin,
            ),
            paletteAct(
              "local-mirror:pause",
              paused ? gt("Resume Sync") : gt("Pause Sync"),
              paused ? PlayIcon : PauseIcon,
              () =>
                void (paused ? mirrorBridge.resumeMirror?.(id) : mirrorBridge.pauseMirror?.(id)),
            ),
            paletteAct(
              "local-mirror:remove",
              gt("Stop & Remove"),
              Trash2Icon,
              () =>
                void removeLocalMirror({
                  ...id,
                  pendingLocalChanges: m.pendingLocalChanges ?? 0,
                  conflictCount: m.conflicts.length,
                }),
            ),
          ],
        },
      ],
    };
  };

  const groups: CommandPaletteGroup[] =
    mirrors.length > 0
      ? [
          {
            value: `${LOCAL_MIRROR_GROUP_PREFIX}active`,
            label: gt("Active mirrors"),
            items: mirrors.map(toSubmenu),
          },
        ]
      : [
          {
            value: `${LOCAL_MIRROR_GROUP_PREFIX}status`,
            label: "",
            items: [
              paletteAct(
                "local-mirror:empty",
                gt("No active Local Mirrors"),
                FolderSyncIcon,
                () => undefined,
                { disabled: true },
              ),
            ],
          },
        ];

  return {
    localMirrorItem: {
      kind: "submenu" as const,
      value: "action:local-mirrors",
      title: gt("Local Mirrors"),
      searchTerms: ["local mirrors", "open locally", "mirror", "sync"],
      icon: <FolderSyncIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <FolderSyncIcon className={ADDON_ICON_CLASS} />,
      groups,
    },
    localMirrorActions,
  };
}
