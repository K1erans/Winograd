import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemWriteScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type {
  DesktopLocalMirrorConflictDiffResult,
  DesktopLocalMirrorConflictResolutionAction,
  DesktopLocalMirrorFileStatus,
  DesktopLocalMirrorWorkspaceConflict,
  DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts/ipc";
import {
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES,
  type LocalMirrorSkippedLargeFile,
} from "@t3tools/contracts/localMirror";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { addDirectoryExclusionGlob } from "@t3tools/shared/localMirrorFilter";
import { relativePathWithinWorkspace } from "@t3tools/shared/localMirrorPath";
import { fileDisplayName } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Predicate from "effect/Predicate";
import { T, part, plural, useGT, useMessages, Var } from "gt-react";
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
import * as LM from "../../state/localMirrorStatus";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { ComposerBanner } from "../chat/ComposerBanner";
import * as CP from "../CommandPalette.logic";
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

type IconComp = typeof CheckIcon;

type Presentation = readonly [BadgeVariant, IconComp, string, string, boolean?];

type Gt = ReturnType<typeof useGT>;

function focusConflicts(detail: FocusDetail) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, { detail }));
  const el = document.querySelector<HTMLElement>('[data-slot="local-mirror-conflict-panel"]');
  el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function presentStatus(
  mirror: DesktopLocalMirrorWorkspaceStatus | null,
  file: DesktopLocalMirrorFileStatus | null,
  writeDenied: boolean,
  gt: Gt,
  compact = false,
): Presentation | null {
  const a = mirror ?? file;

  if (!a) return null;
  const n = mirror ? mirror.conflicts.length : file?.state === "conflict" ? 1 : 0;
  const s = a.state;

  if (s === "halted" || mirror?.circuitBreaker != null)
    return [
      "error",
      ShieldAlertIcon,
      gt`Halted`,
      gt`Local Mirror sync halted by safety breaker.`,
      true,
    ];

  if (n > 0 || s === "conflict")
    return [
      "warning",
      AlertTriangleIcon,
      gt`${plural(
        { count: Math.max(1, n) },
        {
          one: part`${{ count: Math.max(1, n) }} conflict`,
          other: part`${{ count: Math.max(1, n) }} conflicts`,
        },
      )}`,
      gt`Click to review and resolve Local Mirror conflicts.`,
      true,
    ];

  if (s === "paused") return ["secondary", PauseIcon, gt`Paused`, gt`Local Mirror sync is paused.`];

  if (s === "disconnected")
    return [
      "warning",
      CloudOffIcon,
      (a.pendingLocalChanges ?? 0) > 0 && !compact
        ? gt`Disconnected · Pending sync`
        : gt`Disconnected`,
      gt`Local files remain editable offline and sync on reconnect.`,
    ];

  if (s === "error")
    return [
      "error",
      AlertTriangleIcon,
      gt`Sync error`,
      a.lastError ?? gt`Local Mirror sync error.`,
    ];

  if (s === "syncing")
    return [
      "info",
      RefreshCwIcon,
      !compact && mirror?.totalFiles
        ? gt`Syncing ${{ completed: mirror.syncedFiles }}/${{ total: mirror.totalFiles }}`
        : gt`Syncing`,
      gt`Syncing Local Mirror files.`,
    ];

  if (a.readOnly || writeDenied)
    return [
      "secondary",
      LockIcon,
      compact ? gt`Read-only` : gt`Read-only access`,
      gt`Remote changes sync locally; local edits are not pushed.`,
    ];

  return ["success", CheckIcon, gt`Synced`, gt`Local Mirror synced.`];
}

export function describeMirrorBadge(
  mirror: DesktopLocalMirrorWorkspaceStatus | null,
  gt: Gt,
  dirty = false,
): readonly [BadgeVariant, string] {
  const p = presentStatus(mirror, null, false, gt, true);

  return !p
    ? ["outline", gt`Cached`]
    : p[0] === "success" && dirty
      ? ["warning", gt`Pending sync`]
      : [p[0], p[2]];
}

export function LocalMirrorStatusBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly targetPath: string | null;
  readonly workspaceRoot: string | null;
  readonly isFile: boolean;
}) {
  const { environmentId: envId, targetPath, workspaceRoot, isFile } = props;
  const gt = useGT();
  const writeDenied = useEnvironmentScopeDenied(envId, AuthFilesystemWriteScope);
  const { mirrors, files } = LM.useLocalMirrorSnapshot();
  const root = targetPath ? workspaceRoot || (!isFile ? targetPath : null) : null;
  const mirror = LM.findLocalMirror(mirrors, envId, root);
  const rel = targetPath && isFile && root ? relativePathWithinWorkspace(root, targetPath) : null;

  const f =
    rel === null
      ? null
      : (files.find(
          (x) => x.environmentId === envId && x.workspaceRoot === root && x.relativePath === rel,
        ) ?? null);

  const p = presentStatus(mirror, f, writeDenied, gt);

  if (!p) return null;
  const [variant, Icon, label, tooltip, clickable] = p;
  const targetRoot = mirror?.workspaceRoot ?? f?.workspaceRoot ?? workspaceRoot;

  const onClick = () =>
    targetRoot && focusConflicts({ environmentId: envId, workspaceRoot: targetRoot });

  const render = clickable && targetRoot ? <button type="button" onClick={onClick} /> : undefined;

  return (
    <SharedTooltipTrigger
      label={tooltip}
      render={
        <Badge {...(render && { render })} size="sm" variant={variant}>
          <Icon aria-hidden="true" />
          <span>{label}</span>
        </Badge>
      }
    />
  );
}

export function LocalMirrorDropdownItems(p: {
  readonly mirror: DesktopLocalMirrorWorkspaceStatus;
  readonly density?: "default" | "touch";
}) {
  const { mirror, density = "default" } = p;
  const gt = useGT();
  const fmLabel = editorLabelForPlatform("file-manager", navigator.platform, useMessages());
  const paused = mirror.state === "paused";
  const id = { environmentId: mirror.environmentId, workspaceRoot: mirror.workspaceRoot };
  const n = mirror.conflicts.length;

  const onPause = () => {
    const b = window.desktopBridge?.localMirror;
    const msg = paused ? gt`Resumed Local Mirror sync` : gt`Paused Local Mirror sync`;
    void (paused ? b?.resumeMirror?.(id) : b?.pauseMirror?.(id))?.then(() => announce(msg));
  };

  const onCopy = () =>
    void LM.copyLocalMirrorPath(mirror.localPath).then(() => announce(gt`Copied local path`));

  const onFocus = () => focusConflicts(id);
  const onReveal = () => LM.revealLocalMirrorPath(mirror.localPath);
  const onRemove = () => void LM.removeMirrorStatus(mirror);

  const issueText =
    n > 0
      ? gt`${plural(
          { count: n },
          {
            one: part`Resolve ${{ count: n }} conflict`,
            other: part`Resolve ${{ count: n }} conflicts`,
          },
        )}`
      : gt`Review halted mirror`;

  const muted = "text-muted-foreground";

  return (
    <>
      <MenuSeparator />
      {(n > 0 || mirror.circuitBreaker != null) && (
        <MenuItem density={density} onClick={onFocus}>
          <AlertTriangleIcon aria-hidden="true" className="text-warning-foreground" />
          <MenuItemLabel>{issueText}</MenuItemLabel>
        </MenuItem>
      )}
      <MenuItem density={density} onClick={onReveal}>
        <FolderOpenIcon aria-hidden="true" className={muted} />
        <MenuItemLabel>
          <T>
            Reveal in <Var>{fmLabel}</Var>
          </T>
        </MenuItemLabel>
      </MenuItem>
      <MenuItem density={density} onClick={onCopy}>
        <CopyIcon aria-hidden="true" className={muted} />
        <MenuItemLabel>{gt`Copy Local Path`}</MenuItemLabel>
      </MenuItem>
      <MenuItem density={density} onClick={onPause}>
        {paused ? (
          <PlayIcon aria-hidden="true" className={muted} />
        ) : (
          <PauseIcon aria-hidden="true" className={muted} />
        )}
        <MenuItemLabel>{paused ? gt`Resume Sync` : gt`Pause Sync`}</MenuItemLabel>
      </MenuItem>
      <MenuItem density={density} variant="destructive" onClick={onRemove}>
        <Trash2Icon aria-hidden="true" />
        <MenuItemLabel>
          <T>Stop &amp; Remove Mirror</T>
        </MenuItemLabel>
      </MenuItem>
    </>
  );
}

export function LocalMirrorSkippedFilesControl(p: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | null;
  readonly workspaceRoot: string;
  readonly skippedFiles: readonly LocalMirrorSkippedLargeFile[];
}) {
  const gt = useGT();
  const [downloading, setDownloading] = useState<string | null>(null);

  if (p.skippedFiles.length === 0) return null;

  const count = p.skippedFiles.length;

  const aria = gt`${plural(
    { count },
    {
      one: part`${{ count }} large file skipped`,
      other: part`${{ count }} large files skipped`,
    },
  )}`;

  const dl = (relativePath: string) => {
    if (downloading !== null) return;
    setDownloading(relativePath);

    const inp = {
      environmentId: p.environmentId,
      workspaceRoot: p.workspaceRoot,
      relativePath,
      ...(p.environmentLabel && { environmentLabel: p.environmentLabel }),
    };

    void LM.downloadSkippedLocalMirrorFile(inp).finally(() => setDownloading(null));
  };

  return (
    <Popover>
      <PopoverTrigger render={<Button type="button" size="xs" variant="ghost" aria-label={aria} />}>
        <FileWarningIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span className="text-xs text-muted-foreground">
          {gt`${{ count: p.skippedFiles.length }} >10 MB`}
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
            {p.skippedFiles.map((f) => {
              const big = f.sizeBytes > LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES;
              const size = formatBytes(f.sizeBytes);
              const busy = downloading === f.relativePath;

              return (
                <li
                  key={f.relativePath}
                  className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-foreground">{f.relativePath}</div>
                    <div className="text-muted-foreground">
                      {big ? gt`${{ size }} · Over 100 MB limit` : size}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={big || downloading !== null}
                    onClick={() => dl(f.relativePath)}
                  >
                    {busy ? <Spinner /> : <DownloadIcon aria-hidden="true" className="size-3.5" />}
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

export function LocalMirrorConflictPanel(p: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string | null;
}) {
  const { environmentId, workspaceRoot } = p;
  const gt = useGT();

  const [mirrorStatus, setMirrorStatus] = useState<DesktopLocalMirrorWorkspaceStatus | null>(null);

  const [expanded, setExpanded] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [dm, setDm] = useState<{
    conflict: DesktopLocalMirrorWorkspaceConflict;
    loading: boolean;
    result: DesktopLocalMirrorConflictDiffResult | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Desktop IPC mirror status and focus-conflicts event for active workspace
  useEffect(() => {
    const onFocus = (e: Event) => {
      // SAFETY: LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT carries FocusDetail.
      const d = e instanceof CustomEvent ? (e.detail as FocusDetail | undefined) : undefined;

      if (d?.environmentId === environmentId && d.workspaceRoot === workspaceRoot)
        setExpanded(true);
    };

    window.addEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, onFocus);
    const lm = window.desktopBridge?.localMirror;
    const stopFocus = () => window.removeEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, onFocus);

    if (!lm || !workspaceRoot?.trim()) return stopFocus;
    let [cancelled, pushed] = [false, false];

    const unsub = lm.onMirrorStateChange((ms) => {
      if (cancelled) return;
      pushed = true;
      setMirrorStatus(LM.findLocalMirror(ms, environmentId, workspaceRoot));
    });

    void lm
      .getMirrorState({ environmentId, workspaceRoot })
      .then((s) => !cancelled && !pushed && setMirrorStatus(s))
      .catch(() => undefined);

    return () => {
      cancelled = true;
      unsub();
      stopFocus();
    };
  }, [environmentId, workspaceRoot]);

  const active = mirrorStatus
    ? LM.findLocalMirror([mirrorStatus], environmentId, workspaceRoot)
    : null;

  const conflicts = active?.conflicts ?? [];
  const breaker = active?.circuitBreaker ?? null;

  if (!workspaceRoot || (conflicts.length === 0 && breaker === null)) return null;

  const reasonLabel: Record<DesktopLocalMirrorWorkspaceConflict["reason"], string> = {
    "modify-delete-local": gt`Deleted remotely`,
    "modify-delete-remote": gt`Deleted locally`,
    "type-mismatch": gt`Type mismatch`,
    "divergent-edit": gt`Divergent edit`,
    "case-conflict": gt`Case conflict`,
    "nfc-collision": gt`Unicode collision`,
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

  const openDiff = (c: DesktopLocalMirrorWorkspaceConflict) => {
    if (!lm?.getConflictDiff) return;
    setDm({ conflict: c, loading: true, result: null });
    void lm
      .getConflictDiff({ ...id, relativePath: c.relativePath })
      .then((result) => setDm({ conflict: c, loading: false, result }));
  };

  const renderActions = (c: DesktopLocalMirrorWorkspaceConflict) => {
    const md = c.reason.startsWith("modify-delete");
    const busy = busyKey === c.relativePath;

    const act = (action: DesktopLocalMirrorConflictResolutionAction) =>
      void runAction(
        c.relativePath,
        () => lm?.resolveConflict?.({ ...id, relativePath: c.relativePath, action }),
        () => dm?.conflict.relativePath === c.relativePath && setDm(null),
      );

    const onP = () => act(md ? "keep-modified" : "keep-local");
    const onS = () => act(md ? "confirm-delete" : "keep-remote");

    return (
      <>
        <Button size="xs" variant="outline" disabled={busy} onClick={onP}>
          {md ? <T>Keep Modified</T> : <T>Keep Local</T>}
        </Button>
        <Button
          size="xs"
          variant={md ? "destructive-outline" : "outline"}
          disabled={busy}
          onClick={onS}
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

  const brBusy = busyKey === "breaker";
  const onAbort = () => void runAction("breaker", () => lm?.abortMassDelete?.(id));
  const onConfirm = () => void runAction("breaker", () => lm?.confirmMassDelete?.(id));
  const dmRes = dm?.result;
  const dmMuted = dm?.loading || (dmRes?.ok && dmRes.isBinary);

  const conflictTitle = gt`${plural(
    { count: conflicts.length },
    {
      one: part`Local Mirror: ${{ count: conflicts.length }} file held in conflict`,
      other: part`Local Mirror: ${{ count: conflicts.length }} files held in conflict`,
    },
  )}`;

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
              <Button size="xs" variant="outline" disabled={brBusy} onClick={onAbort}>
                {breaker.direction === "local-to-remote" ? (
                  <T>Restore from Remote</T>
                ) : (
                  <T>Keep Local Files</T>
                )}
              </Button>
              <Button size="xs" variant="destructive" disabled={brBusy} onClick={onConfirm}>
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
            onClick={() => setExpanded((v) => !v)}
          >
            <ComposerBanner.Icon>
              <AlertTriangleIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content>
              <span className="font-medium">{conflictTitle}</span>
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
                      onClick={() => openDiff(c)}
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
      <Dialog open={dm !== null} onOpenChange={(o) => !o && setDm(null)}>
        <DialogPopup className="max-w-3xl">
          {dm !== null && (
            <>
              <DialogHeader>
                <DialogTitle>
                  <T>
                    Conflict diff: <Var>{dm.conflict.relativePath}</Var>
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
                {dm.loading || !dmRes?.ok || dmRes.isBinary ? (
                  <p
                    className={
                      dmMuted
                        ? "text-muted-foreground text-sm"
                        : "text-destructive-foreground text-sm"
                    }
                  >
                    {dm.loading ? (
                      <T>Loading out-of-tree conflict diff…</T>
                    ) : !dmRes?.ok ? (
                      (dmRes?.message ?? gt`Unable to read conflict diff.`)
                    ) : (
                      <T>Binary file conflict. Choose which side to keep.</T>
                    )}
                  </p>
                ) : (
                  <div className="space-y-3">
                    {dmRes.unifiedDiff !== null && (
                      <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5">
                        {dmRes.unifiedDiff.split("\n").map((line, i) => (
                          <div
                            key={`L${i + 1}:${line}`}
                            className={cn("whitespace-pre px-1", diffLineClass(line))}
                          >
                            {line || " "}
                          </div>
                        ))}
                      </pre>
                    )}
                    {dmRes.ancestorExists && dmRes.ancestorContent !== null && (
                      <details className="space-y-1.5">
                        <summary className="cursor-pointer text-xs text-muted-foreground">
                          <T>Common ancestor</T>
                        </summary>
                        <pre className="max-h-48 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5">
                          {dmRes.ancestorContent}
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
                {renderActions(dm.conflict)}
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
    LM.subscribeLocalMirrorSafetyValveHost,
    LM.readLocalMirrorSafetyValveState,
    LM.readLocalMirrorSafetyValveState,
  );

  const onExclude = async (directoryPath: string) => {
    if (!request || excludingDir !== null) return;
    setExcludingDir(directoryPath);
    const { environmentId, workspaceRoot } = request;
    const settings = readEnvironment(environmentId)?.serverConfig?.settings ?? null;
    const target = LM.normalizeWorkspaceRoot(workspaceRoot.trim());
    const eq = (p: string) => LM.normalizeWorkspaceRoot(p) === target;
    const projs = appAtomRegistry.get(environmentProjects.projectsAtom);

    const projId =
      projs.find(
        (p) =>
          p.environmentId === environmentId &&
          (eq(p.workspaceRoot) || p.trackedFolders?.some((f) => eq(f.path))),
      )?.id ?? null;

    const curF = settings
      ? resolveProjectSettings(settings, projId).settings.localMirrorFilter
      : DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES;

    const nextFilter = addDirectoryExclusionGlob(curF, directoryPath);

    const patch: ServerSettingsPatch =
      projId !== null
        ? {
            projectSettingsOverrides: {
              [projId]: {
                ...settings?.projectSettingsOverrides[projId],
                localMirrorFilter: nextFilter,
              },
            },
          }
        : { localMirrorFilter: nextFilter };

    const canWrite = readEnvironmentScope(environmentId, AuthSettingsWriteScope);

    const res = canWrite
      ? await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId, input: { patch } },
          { reportFailure: false, reportDefect: false },
        )
      : null;

    setExcludingDir(null);

    if (!res || !Predicate.isTagged(res, "Success"))
      toastManager.add({
        type: "info",
        title: gt`Excluded ${{ directory: directoryPath }} for this open`,
        description: gt`This connection cannot save project settings, so the exclusion applies to this sync session only.`,
      });
    LM.respondToLocalMirrorSafetyValve(request.id, {
      action: "exclude-directory",
      directoryPath,
      nextFilter,
    });
  };

  const sv = request?.safetyValve;

  const onProceed = () =>
    request && LM.respondToLocalMirrorSafetyValve(request.id, { action: "proceed" });

  const onOpenChange = (next: boolean) => {
    if (next || request === null) return;
    setExcludingDir(null);
    LM.respondToLocalMirrorSafetyValve(request.id, { action: "cancel" });
  };

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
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
              {sv.topDirectories.map((d) => (
                <li
                  key={d.path}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono font-medium text-foreground">{d.path}/</div>
                    <div className="text-muted-foreground">
                      {gt`${{ count: d.fileCount.toLocaleString() }} files · ${{ size: formatBytes(d.totalBytes) }}`}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={excludingDir !== null}
                    onClick={() => void onExclude(d.path)}
                  >
                    {excludingDir === d.path ? (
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
          <Button disabled={excludingDir !== null} onClick={onProceed}>
            <T>Proceed anyway</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** Prefix of this submenu's group values; the palette rebuilds them live while it is open. */
export const LOCAL_MIRROR_GROUP_PREFIX = "local-mirrors:";

const act = (
  value: string,
  title: string,
  Icon: IconComp,
  run: () => void | Promise<void>,
  extra?: Partial<CP.CommandPaletteActionItem>,
): CP.CommandPaletteActionItem => ({
  kind: "action",
  value,
  title,
  searchTerms: [],
  icon: <Icon className={CP.ITEM_ICON_CLASS} />,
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
  const { mirrors } = LM.useLocalMirrorSnapshot();

  const activeMirror = LM.useLocalMirrorWorkspaceStatus(
    ws?.environmentId ?? null,
    ws?.workspaceRoot ?? null,
  );

  const { environments } = useEnvironments();
  const [pinnedKeys, setPinnedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const openIn = useOpenInDispatch(ws?.environmentId ?? null, "open workspace locally");
  const [preferredEditor] = usePreferredEditor(openIn.desktopLocalEditors);
  const lm = typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;
  const editor: EditorId = preferredEditor ?? openIn.desktopLocalEditors[0] ?? "file-manager";
  const wsDesc = ws ? { description: fileDisplayName(ws.workspaceRoot) } : undefined;

  const copyToast = async (p: string, title: string) => {
    await LM.copyLocalMirrorPath(p);
    toastManager.add({ type: "success", title });
  };

  const openWs = () => {
    if (ws)
      void openIn.dispatch({
        action: "open-editor",
        targetPath: ws.workspaceRoot,
        editor,
        isFile: false,
        transport: "local-mirror",
      });
  };

  const copyWs = async () => {
    if (!ws) return;
    const title = gt`Copied local workspace path`;

    if (activeMirror) return copyToast(activeMirror.localPath, title);
    await openIn.dispatch({
      action: "copy-local-path",
      targetPath: ws.workspaceRoot,
      isFile: false,
      transport: "local-mirror",
    });
    toastManager.add({ type: "success", title });
  };

  const localMirrorActions =
    ws && openIn.canOpenLocally
      ? [
          act(
            "action:local-mirror:open-workspace",
            gt`Open Workspace Locally`,
            FolderSyncIcon,
            openWs,
            { ...wsDesc, searchTerms: ["open locally", "local mirror", "mirror"] },
          ),
          act(
            "action:local-mirror:copy-workspace-path",
            gt`Copy Local Workspace Path`,
            ClipboardCopyIcon,
            copyWs,
            { ...wsDesc, searchTerms: ["copy local path", "local mirror"] },
          ),
        ]
      : [];

  if (!lm || (mirrors.length === 0 && localMirrorActions.length === 0))
    return { localMirrorItem: null, localMirrorActions };

  const toSubmenu = (m: DesktopLocalMirrorWorkspaceStatus): CP.CommandPaletteSubmenuItem => {
    const name = fileDisplayName(m.workspaceRoot);

    const env =
      environments.find((e) => e.environmentId === m.environmentId)?.label ?? m.environmentId;

    const key = `${m.environmentId}\0${m.workspaceRoot}`;
    const [pinned, paused] = [pinnedKeys.has(key), m.state === "paused"];
    const [, statusText] = describeMirrorBadge(m, gt);
    const id = { environmentId: m.environmentId, workspaceRoot: m.workspaceRoot };

    const togglePin = async () => {
      await lm.pinMirror?.({ ...id, pinned: !pinned });
      setPinnedKeys(
        (prev) => new Set(pinned ? [...prev].filter((x) => x !== key) : [...prev, key]),
      );
    };

    const openEd = () =>
      void window.desktopBridge?.localLauncher?.openPath({ path: m.localPath, editor });

    const openLbl = gt({ context: "verb, opens the local mirror in an editor" })`Open`;
    const revLbl = gt({ context: "verb, reveals local mirror in file manager" })`Reveal`;

    const pinLbl = pinned
      ? gt({ context: "verb, unpins a cached local mirror" })`Unpin`
      : gt({ context: "verb, pins a cached local mirror" })`Pin`;

    const onPause = () => void (paused ? lm.resumeMirror?.(id) : lm.pauseMirror?.(id));
    const onCopy = () => copyToast(m.localPath, gt`Copied local path`);

    const items = [
      act("local-mirror:open", openLbl, SquareArrowOutUpRightIcon, openEd),
      act("local-mirror:reveal", revLbl, FolderOpenIcon, () =>
        LM.revealLocalMirrorPath(m.localPath),
      ),
      act("local-mirror:copy", gt`Copy Local Path`, ClipboardCopyIcon, onCopy),
      act("local-mirror:pin", pinLbl, pinned ? PinOffIcon : PinIcon, togglePin),
      act(
        "local-mirror:pause",
        paused ? gt`Resume Sync` : gt`Pause Sync`,
        paused ? PlayIcon : PauseIcon,
        onPause,
      ),
      act(
        "local-mirror:remove",
        gt`Stop & Remove`,
        Trash2Icon,
        () => void LM.removeMirrorStatus(m),
      ),
    ];

    return {
      kind: "submenu",
      value: `local-mirror:${m.environmentId}:${m.workspaceRoot}`,
      title: name,
      description: [env, statusText, ...(pinned ? [gt`Pinned`] : [])].join(" · "),
      searchTerms: [name, m.workspaceRoot, env, statusText, "local mirror"],
      icon: <HardDriveIcon className={CP.ITEM_ICON_CLASS} />,
      addonIcon: <HardDriveIcon className={CP.ADDON_ICON_CLASS} />,
      groups: [{ value: "local-mirror-actions", label: `${name} (${env})`, items }],
    };
  };

  const emptyItem = act(
    "local-mirror:empty",
    gt`No active Local Mirrors`,
    FolderSyncIcon,
    () => undefined,
    { disabled: true },
  );

  const groups =
    mirrors.length > 0
      ? [
          {
            value: `${LOCAL_MIRROR_GROUP_PREFIX}active`,
            label: gt`Active mirrors`,
            items: mirrors.map(toSubmenu),
          },
        ]
      : [{ value: `${LOCAL_MIRROR_GROUP_PREFIX}status`, label: "", items: [emptyItem] }];

  return {
    localMirrorItem: {
      kind: "submenu" as const,
      value: "action:local-mirrors",
      title: gt`Local Mirrors`,
      searchTerms: ["local mirrors", "open locally", "mirror", "sync"],
      icon: <FolderSyncIcon className={CP.ITEM_ICON_CLASS} />,
      addonIcon: <FolderSyncIcon className={CP.ADDON_ICON_CLASS} />,
      groups,
    },
    localMirrorActions,
  };
}
