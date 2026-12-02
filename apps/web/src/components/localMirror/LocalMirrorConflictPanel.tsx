import type {
  DesktopLocalMirrorConflictDiffResult,
  DesktopLocalMirrorConflictResolutionAction,
  DesktopLocalMirrorWorkspaceConflict,
  DesktopLocalMirrorWorkspaceConflictReason,
  DesktopLocalMirrorWorkspaceStatus,
  EnvironmentId,
} from "@t3tools/contracts";
import { Plural, T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, FileDiffIcon, ShieldAlertIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { ComposerBanner } from "../chat/ComposerBanner";
import {
  LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT,
  type LocalMirrorFocusConflictsDetail,
} from "../chat/LocalMirrorStatusBadge.logic";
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
import {
  conflictActionPair,
  findWorkspaceMirrorStatus,
  formatCircuitBreakerPercent,
  isModifyDeleteConflict,
} from "./LocalMirrorConflictPanel.logic";

interface DiffModalState {
  readonly conflict: DesktopLocalMirrorWorkspaceConflict;
  readonly loading: boolean;
  readonly result: DesktopLocalMirrorConflictDiffResult | null;
}

function ConflictReasonBadge({
  reason,
}: {
  readonly reason: DesktopLocalMirrorWorkspaceConflictReason;
}) {
  if (reason === "modify-delete-local") {
    return (
      <Badge variant="warning" size="sm">
        <T>Deleted remotely</T>
      </Badge>
    );
  }

  if (reason === "modify-delete-remote") {
    return (
      <Badge variant="warning" size="sm">
        <T>Deleted locally</T>
      </Badge>
    );
  }

  if (reason === "type-mismatch") {
    return (
      <Badge variant="warning" size="sm">
        <T>Type mismatch</T>
      </Badge>
    );
  }

  return (
    <Badge variant="warning" size="sm">
      <T>Divergent edit</T>
    </Badge>
  );
}

function ConflictDiffLines({ diffText }: { readonly diffText: string }) {
  const entries = diffText.split("\n").map((line, lineOffset) => ({
    id: `L${lineOffset + 1}:${line}`,
    line,
  }));

  return (
    <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5">
      {entries.map((entry) => {
        const lineClass =
          entry.line.startsWith("+") && !entry.line.startsWith("+++")
            ? "bg-success/12 text-success-foreground"
            : entry.line.startsWith("-") && !entry.line.startsWith("---")
              ? "bg-destructive/12 text-destructive-foreground"
              : entry.line.startsWith("@@")
                ? "text-info-foreground"
                : "text-foreground";

        return (
          <div key={entry.id} className={cn("whitespace-pre px-1", lineClass)}>
            {entry.line.length > 0 ? entry.line : " "}
          </div>
        );
      })}
    </pre>
  );
}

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
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [breakerBusy, setBreakerBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [diffModal, setDiffModal] = useState<DiffModalState | null>(null);
  const [showAncestor, setShowAncestor] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Desktop IPC Local Mirror status updates for the active workspace
  useEffect(() => {
    const localMirror = window.desktopBridge?.localMirror;

    if (!localMirror || !workspaceRoot || workspaceRoot.trim().length === 0) {
      return;
    }

    let cancelled = false;

    void localMirror.getMirrorState({ environmentId, workspaceRoot }).then((status) => {
      if (!cancelled) {
        setMirrorStatus(status);
      }
    });

    const unsubscribe = localMirror.onMirrorStateChange((mirrors) => {
      if (!cancelled) {
        setMirrorStatus(findWorkspaceMirrorStatus(mirrors, environmentId, workspaceRoot));
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [environmentId, workspaceRoot]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window focus-conflicts custom event from OpenInPicker badge
  useEffect(() => {
    const handleFocus = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      // SAFETY: LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT carries LocalMirrorFocusConflictsDetail.
      const detail = event.detail as LocalMirrorFocusConflictsDetail | undefined;

      if (
        detail &&
        detail.environmentId === environmentId &&
        detail.workspaceRoot === workspaceRoot
      ) {
        setExpanded(true);
      }
    };

    window.addEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, handleFocus);

    return () => {
      window.removeEventListener(LOCAL_MIRROR_FOCUS_CONFLICTS_EVENT, handleFocus);
    };
  }, [environmentId, workspaceRoot]);

  const activeMirrorStatus =
    mirrorStatus !== null
      ? findWorkspaceMirrorStatus([mirrorStatus], environmentId, workspaceRoot)
      : null;

  const conflicts = activeMirrorStatus?.conflicts ?? [];
  const circuitBreaker = activeMirrorStatus?.circuitBreaker ?? null;

  if (!workspaceRoot || (conflicts.length === 0 && circuitBreaker === null)) {
    return null;
  }

  const handleResolveConflict = async (
    relativePath: string,
    action: DesktopLocalMirrorConflictResolutionAction,
  ) => {
    const localMirror = window.desktopBridge?.localMirror;

    if (!localMirror?.resolveConflict) return;

    setBusyPath(relativePath);
    setErrorMessage(null);

    const result = await localMirror.resolveConflict({
      environmentId,
      workspaceRoot,
      relativePath,
      action,
    });

    setBusyPath(null);

    if (!result.ok) {
      setErrorMessage(result.message);

      return;
    }

    if (diffModal?.conflict.relativePath === relativePath) {
      setDiffModal(null);
      setShowAncestor(false);
    }
  };

  const handleOpenDiff = async (conflict: DesktopLocalMirrorWorkspaceConflict) => {
    const localMirror = window.desktopBridge?.localMirror;

    if (!localMirror?.getConflictDiff) return;

    setShowAncestor(false);
    setDiffModal({ conflict, loading: true, result: null });

    const result = await localMirror.getConflictDiff({
      environmentId,
      workspaceRoot,
      relativePath: conflict.relativePath,
    });

    setDiffModal({ conflict, loading: false, result });
  };

  const handleCircuitBreakerAction = async (kind: "confirm" | "abort") => {
    const localMirror = window.desktopBridge?.localMirror;
    const fn = kind === "confirm" ? localMirror?.confirmMassDelete : localMirror?.abortMassDelete;

    if (!fn) return;

    setBreakerBusy(true);
    setErrorMessage(null);

    const result = await fn({ environmentId, workspaceRoot });

    setBreakerBusy(false);

    if (!result.ok) {
      setErrorMessage(result.message);
    }
  };

  const renderConflictActionButtons = (conflict: DesktopLocalMirrorWorkspaceConflict) => {
    const pair = conflictActionPair(conflict.reason);
    const isModDel = isModifyDeleteConflict(conflict.reason);
    const isBusy = busyPath === conflict.relativePath;

    return (
      <>
        <Button
          size="xs"
          variant="outline"
          disabled={isBusy}
          onClick={() => {
            void handleResolveConflict(conflict.relativePath, pair.primary);
          }}
        >
          {isModDel ? <T>Keep Modified</T> : <T>Keep Local</T>}
        </Button>
        <Button
          size="xs"
          variant={isModDel ? "destructive-outline" : "outline"}
          disabled={isBusy}
          onClick={() => {
            void handleResolveConflict(conflict.relativePath, pair.secondary);
          }}
        >
          {isModDel ? <T>Confirm Delete</T> : <T>Keep Remote</T>}
        </Button>
      </>
    );
  };

  return (
    <div className="mb-1.5 flex flex-col gap-1.5" data-slot="local-mirror-conflict-panel">
      {circuitBreaker !== null ? (
        <ComposerBanner.Root variant="error" detached density="comfortable" role="alert">
          <ComposerBanner.Row layout="wrap-actions">
            <ComposerBanner.Icon>
              <ShieldAlertIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content className="flex-wrap">
              <span className="font-medium">
                {circuitBreaker.kind === "root-emptied" ? (
                  circuitBreaker.direction === "local-to-remote" ? (
                    <T>Local Mirror halted: local workspace became empty</T>
                  ) : (
                    <T>Local Mirror halted: remote workspace became empty</T>
                  )
                ) : (
                  <T>
                    Local Mirror paused: <Var>{circuitBreaker.deletedFileCount}</Var> of{" "}
                    <Var>{circuitBreaker.ancestorFileCount}</Var> files (
                    <Var>{formatCircuitBreakerPercent(circuitBreaker.ratio)}</Var>%) deleted locally
                  </T>
                )}
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <Button
                size="xs"
                variant="outline"
                disabled={breakerBusy}
                onClick={() => {
                  void handleCircuitBreakerAction("abort");
                }}
              >
                {circuitBreaker.direction === "local-to-remote" ? (
                  <T>Restore from Remote</T>
                ) : (
                  <T>Keep Local Files</T>
                )}
              </Button>
              <Button
                size="xs"
                variant="destructive"
                disabled={breakerBusy}
                onClick={() => {
                  void handleCircuitBreakerAction("confirm");
                }}
              >
                <T>Confirm Delete</T>
              </Button>
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      ) : null}

      {conflicts.length > 0 ? (
        <ComposerBanner.Root variant="warning" detached density="comfortable" role="status">
          <ComposerBanner.Row
            render={<button type="button" />}
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <ComposerBanner.Icon>
              <AlertTriangleIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content>
              <span className="font-medium">
                <T>
                  Local Mirror:{" "}
                  <Plural
                    n={conflicts.length}
                    one={
                      <>
                        <Var>{conflicts.length}</Var> file held in conflict
                      </>
                    }
                    other={
                      <>
                        <Var>{conflicts.length}</Var> files held in conflict
                      </>
                    }
                  />
                </T>
              </span>
              <span className="truncate text-muted-foreground">
                <T>Other files keep syncing normally</T>
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <ComposerBanner.ToggleIcon expanded={expanded} />
            </ComposerBanner.Actions>
          </ComposerBanner.Row>

          {expanded ? (
            <ComposerBanner.Children>
              {conflicts.map((conflict) => (
                <ComposerBanner.Row key={conflict.relativePath} layout="wrap-actions">
                  <ComposerBanner.Icon>
                    <FileDiffIcon />
                  </ComposerBanner.Icon>
                  <ComposerBanner.Content className="flex-wrap gap-1.5">
                    <code className="min-w-0 truncate font-mono text-xs">
                      {conflict.relativePath}
                    </code>
                    <ConflictReasonBadge reason={conflict.reason} />
                  </ComposerBanner.Content>
                  <ComposerBanner.Actions>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busyPath === conflict.relativePath}
                      onClick={() => {
                        void handleOpenDiff(conflict);
                      }}
                    >
                      <T>View Diff</T>
                    </Button>
                    {renderConflictActionButtons(conflict)}
                  </ComposerBanner.Actions>
                </ComposerBanner.Row>
              ))}
            </ComposerBanner.Children>
          ) : null}

          {errorMessage !== null ? (
            <ComposerBanner.Body className="pt-1 text-destructive-foreground">
              {errorMessage}
            </ComposerBanner.Body>
          ) : null}
        </ComposerBanner.Root>
      ) : null}

      <Dialog
        open={diffModal !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDiffModal(null);
            setShowAncestor(false);
          }
        }}
      >
        <DialogPopup className="max-w-3xl">
          {diffModal !== null ? (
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
                {diffModal.loading ? (
                  <p className="text-muted-foreground text-sm">
                    <T>Loading out-of-tree conflict diff…</T>
                  </p>
                ) : diffModal.result === null || !diffModal.result.ok ? (
                  <p className="text-destructive-foreground text-sm">
                    {diffModal.result && !diffModal.result.ok
                      ? diffModal.result.message
                      : gt("Unable to read conflict diff.")}
                  </p>
                ) : diffModal.result.isBinary ? (
                  <p className="text-muted-foreground text-sm">
                    <T>Binary file conflict. Choose which side to keep.</T>
                  </p>
                ) : (
                  <div className="space-y-3">
                    {diffModal.result.unifiedDiff !== null ? (
                      <ConflictDiffLines diffText={diffModal.result.unifiedDiff} />
                    ) : null}
                    {diffModal.result.ancestorExists &&
                    diffModal.result.ancestorContent !== null ? (
                      <div className="space-y-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setShowAncestor((prev) => !prev)}
                        >
                          {showAncestor ? <T>Hide common ancestor</T> : <T>Show common ancestor</T>}
                        </Button>
                        {showAncestor ? (
                          <pre className="max-h-48 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5">
                            {diffModal.result.ancestorContent}
                          </pre>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )}
              </DialogPanel>
              <DialogFooter>
                <DialogClose render={<Button size="sm" variant="ghost" />}>
                  <T>Close</T>
                </DialogClose>
                {renderConflictActionButtons(diffModal.conflict)}
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>
    </div>
  );
}
