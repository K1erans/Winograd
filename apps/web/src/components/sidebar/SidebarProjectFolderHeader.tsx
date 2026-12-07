import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ContextMenuSource } from "@t3tools/contracts";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { memo, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { SidebarFolderDot } from "./sidebarView.logic";
import type { SidebarFolderDrag } from "./useSidebarProjectNesting";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

/** The status dot shared by folder, branch and shelf headers and the attention strip. */
export function SidebarStatusDot({
  dot,
  className,
}: {
  dot: SidebarFolderDot;
  className?: string;
}) {
  const m = useMessages();

  return (
    <span
      data-status-dot={dot}
      className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot], className)}
    >
      <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
    </span>
  );
}

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(folderKey: string) {
  return `folder:${folderKey}`;
}

/** The roll-up of threads a header hides, read with the device's own visits. */
export function useHiddenThreadsDot(
  hiddenThreads: readonly EnvironmentThreadShell[],
): SidebarFolderDot | null {
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);

  return hiddenThreads.length > 0
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
}

const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];

// Deeper levels share the last indent, so a deep row keeps room for its name.
const MAX_TREE_INDENT = 6;

/** Indents a sub-project's rows by its depth in the project tree; nothing at the top level. */
export function sidebarTreeIndent(depth: number): CSSProperties | undefined {
  return depth > 0 ? { marginInlineStart: `${Math.min(depth, MAX_TREE_INDENT)}rem` } : undefined;
}

/**
 * A project's header over its threads. Only a project with sub-projects folds; otherwise the
 * Projects picker is how a project leaves the list. It stays a tree row so arrow keys reach it,
 * its threads name it as parent, and a sub-project's header names its parent's.
 */
export const SidebarFolderHeader = memo(function SidebarFolderHeader(props: {
  rowId: string;
  icon: ReactNode;
  label: string;
  newThread: { label: string; onClick: () => void };
  onContextMenu: (position: { x: number; y: number }, source: ContextMenuSource) => void;
  /** Pinned folders open their project page. */
  onOpen?: () => void;
  isActive?: boolean;
  depth?: number;
  /** The parent project's header row, for a sub-project. */
  parentRowId?: string;
  /** Present when the project has sub-projects to fold away. */
  fold?: {
    collapsed: boolean;
    hiddenThreads: readonly EnvironmentThreadShell[];
    onToggle: () => void;
  };
  drag?: SidebarFolderDrag;
}) {
  const { rowId, newThread, onOpen, fold, drag } = props;
  const gt = useGT();
  const dot = useHiddenThreadsDot(fold?.collapsed ? fold.hiddenThreads : EMPTY_THREADS);

  return (
    <li
      data-testid="sidebar-project-folder"
      className="group/project-folder relative mt-2 list-none first:mt-0"
      style={sidebarTreeIndent(props.depth ?? 0)}
    >
      <div
        tabIndex={0}
        data-sidebar-row={rowId}
        data-sidebar-parent={props.parentRowId}
        data-drop-target={drag?.dropTarget ? "true" : undefined}
        aria-current={props.isActive ? "page" : undefined}
        {...(drag
          ? {
              draggable: drag.draggable,
              onDragStart: drag.onDragStart,
              onDragEnd: drag.onDragEnd,
              onDragOver: drag.onDragOver,
              onDragLeave: drag.onDragLeave,
              onDrop: drag.onDrop,
            }
          : {})}
        {...(onOpen
          ? {
              role: "button",
              onClick: onOpen,
              onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                onOpen();
              },
            }
          : {})}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
        }}
        className={cn(
          "flex h-8 w-full items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          onOpen && "cursor-pointer hover:bg-sidebar-row-hover",
          props.isActive && "bg-sidebar-row-selected",
          fold && "pe-14",
          drag?.dropTarget && "bg-sidebar-row-hover ring-2 ring-primary ring-inset",
        )}
      >
        {props.icon}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90">
          {props.label}
        </span>
        {dot ? <SidebarStatusDot dot={dot} /> : null}
      </div>
      {fold ? (
        <span className="absolute inset-y-0 right-7 flex items-center">
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-expanded={!fold.collapsed}
            aria-label={
              fold.collapsed
                ? gt`Expand ${{ project: props.label }}`
                : gt`Collapse ${{ project: props.label }}`
            }
            onClick={fold.onToggle}
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("transition-transform", fold.collapsed && "-rotate-90")}
            />
          </Button>
        </span>
      ) : null}
      <span className="absolute inset-y-0 right-1 flex items-center opacity-0 has-[:focus-visible]:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={newThread.label}
              onClick={newThread.onClick}
            />
          }
          label={newThread.label}
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});
