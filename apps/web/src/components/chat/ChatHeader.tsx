import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon, CornerLeftUpIcon } from "lucide-react";
import {
  memo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { flushSync } from "react-dom";
import { isTrailingDoubleClick } from "../Sidebar.logic";
import { Badge } from "../ui/badge";
import { toastManager } from "../ui/toast";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { readLocalApi } from "~/localApi";
import { threadEnvironment } from "../../state/threads";
import { canShareWithGuestAtom } from "./guestShareAvailability";
import { shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { GuestShareIndicator } from "./GuestShareControls";
import { THREAD_TAB_TITLE_CLASS_NAME, ThreadTabStrip } from "./ThreadTabStrip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface ChatHeaderProps {
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId;
  activeThreadTitle: string;
  activeThreadLinkOrigin?: string | null | undefined;
  isServerThread: boolean;
  activeProject: EnvironmentProject | null;
  /** Where the thread came from: its parent, the thread it was forked from or that launched it. */
  originTitle: string | null;
  /** How it came from there, for the link's tooltip and accessible name. */
  originDescription: string | null;
  onOpenOrigin: () => void;
  /** The origin thread, for its own menu. Omitted when the thread came from a workflow run. */
  originThreadEnvironmentId?: EnvironmentId | undefined;
  originThreadId?: ThreadId | undefined;
  rightPanelOpen: boolean;
  /** Omitted where the project is a plain label: a thread pop-out starts no threads. */
  onNewThreadInProject?: (() => void) | undefined;
  onOpenProjectSettings?: (() => void) | undefined;
  onFindInThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
}

function resolveRenameCommit(input: {
  readonly title: string;
  readonly originalTitle: string;
}): { action: "commit"; title: string } | { action: "reject-empty" } | { action: "noop" } {
  const trimmed = input.title.trim();

  if (trimmed.length === 0) return { action: "reject-empty" };

  if (trimmed === input.originalTitle) return { action: "noop" };

  return { action: "commit", title: trimmed };
}

export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadId,
  activeThreadTitle,
  activeThreadLinkOrigin,
  isServerThread,
  activeProject,
  originTitle,
  originDescription,
  onOpenOrigin,
  originThreadEnvironmentId,
  originThreadId,
  rightPanelOpen,
  onNewThreadInProject,
  onOpenProjectSettings,
  onFindInThread,
}: ChatHeaderProps) {
  const gt = useGT();
  const m = useMessages();
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadRef = scopeThreadRef(activeThreadEnvironmentId, activeThreadId);

  const canOperateThread = useEnvironmentScope(
    activeThreadEnvironmentId,
    AuthOrchestrationOperateScope,
  );

  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(activeThreadEnvironmentId));
  const originThreadRef =
    originThreadEnvironmentId !== undefined && originThreadId !== undefined
      ? scopeThreadRef(originThreadEnvironmentId, originThreadId)
      : null;
  const canShareOriginWithGuest = useAtomValue(
    canShareWithGuestAtom(originThreadEnvironmentId ?? activeThreadEnvironmentId),
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });

  const [renaming, setRenaming] = useState<{
    threadId: ThreadId;
    environmentId: EnvironmentId;
    title: string;
  } | null>(null);

  if (
    renaming !== null &&
    (renaming.threadId !== activeThreadId ||
      renaming.environmentId !== activeThreadEnvironmentId ||
      !canOperateThread)
  ) {
    setRenaming(null);
  }

  const renamingTitle =
    canOperateThread &&
    renaming?.threadId === activeThreadId &&
    renaming.environmentId === activeThreadEnvironmentId
      ? renaming.title
      : null;
  const renameCommittedRef = useRef(false);
  const titleButtonRef = useRef<HTMLButtonElement>(null);

  const startRename = () => {
    if (
      !isServerThread ||
      !readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    renameCommittedRef.current = false;
    setRenaming({
      environmentId: activeThreadEnvironmentId,
      threadId: activeThreadId,
      title: activeThreadTitle,
    });
  };

  const closeRename = () => {
    flushSync(() => setRenaming(null));
    titleButtonRef.current?.focus({ preventScroll: true });
  };

  const commitRename = (title: string) => {
    setRenaming(null);

    if (!readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)) return;

    const resolution = resolveRenameCommit({
      title,
      originalTitle: renamingTitle ?? activeThreadTitle,
    });

    if (resolution.action === "reject-empty") {
      toastManager.add({ type: "warning", title: gt`Thread title cannot be empty` });

      return;
    }

    if (resolution.action === "noop") return;
    void updateThreadMetadata({
      environmentId: activeThreadEnvironmentId,
      input: { threadId: activeThreadId, title: resolution.title },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Failed to rename thread`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        });
      }
    });
  };

  const { openMenu, closeMenu } = useThreadActionMenu({
    threadRef: isServerThread ? activeThreadRef : null,
    projectCwd: activeProjectCwd,
    onStartRename: startRename,
    onFind: onFindInThread,
    canShareWithGuest,
    shortcutLabel: (command) => shortcutLabelForCommand(keybindings, command),
  });
  const { openMenu: openOriginMenu } = useThreadActionMenu({
    threadRef: originThreadRef,
    projectCwd: null,
    canShareWithGuest: canShareOriginWithGuest,
  });
  const handleOriginContextMenu = (event: ReactMouseEvent) => {
    // The header's own handler opens the current thread's menu.
    event.stopPropagation();
    if (originThreadRef === null) return;
    event.preventDefault();
    openOriginMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const openMenuFromTitle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (isTrailingDoubleClick(event.detail)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    openMenu({ x: rect.left, y: rect.bottom + 4 }, contextMenuSourceOf(event));
  };
  // A native menu takes the second click, so only the in-page menu lets a double-click reach here.
  const handleTitleDoubleClick = (event: ReactMouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    if ((event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null) return;
    closeMenu();
    startRename();
  };

  const handleHeaderContextMenu = (event: ReactMouseEvent) => {
    if (renamingTitle !== null) return;

    if (!isServerThread && onOpenProjectSettings === undefined) return;
    event.preventDefault();

    if (!isServerThread) {
      const api = readLocalApi();

      if (!api) return;
      void api.contextMenu
        .show(
          [{ id: "project-settings", label: gt`Project settings`, icon: "settings" }],
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        )
        .then((action) => {
          if (action === "project-settings") onOpenProjectSettings?.();
        });

      return;
    }

    openMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };

  const handleRenameKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    if (event.key === "Enter") {
      event.preventDefault();
      renameCommittedRef.current = true;
      commitRename(event.currentTarget.value);
      closeRename();
    } else if (event.key === "Escape") {
      event.preventDefault();
      renameCommittedRef.current = true;
      closeRename();
    }
  };

  const titleContent =
    renamingTitle !== null ? (
      <input
        autoFocus
        dir="auto"
        aria-label={gt`Thread title`}
        className="min-w-0 flex-1 rounded-sm bg-transparent font-mono text-xs font-semibold text-foreground outline-none ring-1 ring-inset ring-ring/50 focus:ring-ring"
        defaultValue={renamingTitle}
        onBlur={(event) => {
          if (renameCommittedRef.current) return;

          if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest("button")) {
            setRenaming(null);

            return;
          }

          commitRename(event.currentTarget.value);
        }}
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={handleRenameKeyDown}
      />
    ) : isServerThread ? (
      <SharedTooltipTrigger
        render={
          <button
            ref={titleButtonRef}
            type="button"
            aria-label={gt`Thread actions for ${{ title: activeThreadTitle }}`}
            aria-haspopup="menu"
            onClick={openMenuFromTitle}
            onDoubleClick={canOperateThread ? handleTitleDoubleClick : undefined}
            className="group/thread-title flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
        label={<div dir={textDirection(activeThreadTitle)}>{activeThreadTitle}</div>}
      >
        <h2
          className={cn(THREAD_TAB_TITLE_CLASS_NAME, "flex-initial font-medium")}
          dir={textDirection(activeThreadTitle)}
        >
          {activeThreadTitle}
        </h2>
        <ChevronDownIcon
          aria-hidden
          data-thread-title-chevron
          className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/thread-title:opacity-100 group-focus-visible/thread-title:opacity-100"
        />
      </SharedTooltipTrigger>
    ) : (
      <h2
        className={cn(THREAD_TAB_TITLE_CLASS_NAME, "font-medium")}
        dir={textDirection(activeThreadTitle)}
      >
        {activeThreadTitle}
      </h2>
    );

  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 items-center gap-2 self-stretch",
        rightPanelOpen ? "pr-9 sm:pr-7" : "pr-28 sm:pr-23",
      )}
    >
      <ThreadTabStrip
        activeKey={isServerThread ? scopedThreadKey(activeThreadRef) : null}
        activeTitle={activeThreadTitle}
        activeProject={activeProject}
        activeTitleContent={titleContent}
        onActiveContextMenu={handleHeaderContextMenu}
        onNewThread={onNewThreadInProject}
      />
      {originTitle !== null ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={originDescription ?? originTitle}
              onClick={onOpenOrigin}
              onContextMenu={handleOriginContextMenu}
              className="inline-flex max-w-40 shrink-0 cursor-pointer items-center gap-1 rounded-sm text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={originDescription ?? originTitle}
        >
          <CornerLeftUpIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{originTitle}</span>
        </SharedTooltipTrigger>
      ) : null}
      {renamingTitle === null && activeThreadLinkOrigin ? (
        <SharedTooltipTrigger
          render={<Badge variant="info" size="sm" />}
          label={
            <>
              <T>
                Started by an agent on <Var>{activeThreadLinkOrigin}</Var> through a linked
                environment.
              </T>
            </>
          }
        >
          <T>
            From <Var>{activeThreadLinkOrigin}</Var>
          </T>
        </SharedTooltipTrigger>
      ) : null}
      {isServerThread ? <GuestShareIndicator threadRef={activeThreadRef} /> : null}
      <span aria-hidden className="h-4 w-px shrink-0 bg-border" />
    </div>
  );
});
