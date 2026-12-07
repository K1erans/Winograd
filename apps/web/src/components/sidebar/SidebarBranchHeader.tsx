import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { ChevronDownIcon, GitBranchIcon } from "lucide-react";
import { part, plural, useGT } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import {
  SidebarStatusDot,
  sidebarTreeIndent,
  useHiddenThreadsDot,
} from "./SidebarProjectFolderHeader";

/** A branch line inside a project folder, over the threads that share the branch. */
export const SidebarBranchHeader = memo(function SidebarBranchHeader(props: {
  rowId: string;
  parentRowId: string;
  branch: string;
  collapsed: boolean;
  threads: readonly EnvironmentThreadShell[];
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: () => void;
  /** Sub-project levels above the folder holding this branch. */
  depth?: number;
}) {
  const gt = useGT();
  const dot = useHiddenThreadsDot(props.hiddenThreads);

  return (
    <li
      data-testid="sidebar-branch-line"
      className="list-none"
      style={sidebarTreeIndent(props.depth ?? 0)}
    >
      <button
        type="button"
        data-sidebar-row={props.rowId}
        data-sidebar-parent={props.parentRowId}
        aria-expanded={!props.collapsed}
        aria-label={gt`Branch ${{ branch: props.branch }}, ${plural(
          { count: props.threads.length },
          {
            one: part`${{ count: props.threads.length }} thread`,
            other: part`${{ count: props.threads.length }} threads`,
          },
        )}`}
        onClick={props.onToggle}
        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) ps-9 pe-(--sidebar-row-content-inset) text-left text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <GitBranchIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{props.branch}</span>
        {dot ? <SidebarStatusDot dot={dot} /> : null}
        {props.collapsed ? (
          <span className="text-xs tabular-nums">{props.threads.length}</span>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", props.collapsed && "-rotate-90")}
        />
      </button>
    </li>
  );
});
