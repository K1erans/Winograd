import { useGT } from "gt-react";
import { ClockIcon, FoldersIcon, PlusIcon } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";

import { cn } from "~/lib/utils";
import { TriangleFaceIcon } from "../buds/TriangleFaceIcon";
import { Kbd } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const ROW_CLASS_NAME =
  "flex h-9 w-full cursor-pointer items-center gap-3 rounded-md px-(--sidebar-row-content-inset) text-left text-sm font-medium text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50";

const ICON_CLASS_NAME = "size-4 shrink-0 text-(--sidebar-icon-color)";

/** The sidebar's top menu: start a thread, open projects, buds, and scheduled tasks. */
export function SidebarNavMenu(props: {
  newThread: {
    onClick: (event: ReactMouseEvent) => void;
    disabled: boolean;
    shortcutLabel: string | null | undefined;
    tooltip: ReactNode;
  };
  projectsActive: boolean;
  onOpenProjects: () => void;
  budsActive: boolean;
  onOpenBuds: () => void;
  scheduledActive: boolean;
  onOpenScheduled: () => void;
}) {
  const gt = useGT();

  return (
    <nav aria-label={gt`Sidebar menu`} className="flex flex-col gap-px">
      <SharedTooltipTrigger
        side="right"
        label={props.newThread.tooltip}
        render={
          <button
            type="button"
            data-testid="sidebar-nav-new"
            disabled={props.newThread.disabled}
            onClick={props.newThread.onClick}
            className={cn(ROW_CLASS_NAME, "bg-sidebar-control-surface")}
          />
        }
      >
        <PlusIcon aria-hidden className={ICON_CLASS_NAME} />
        <span className="min-w-0 flex-1 truncate">{gt({ context: "new thread" })`New`}</span>
        {props.newThread.shortcutLabel ? <Kbd>{props.newThread.shortcutLabel}</Kbd> : null}
      </SharedTooltipTrigger>
      <button
        type="button"
        aria-current={props.projectsActive ? "page" : undefined}
        data-testid="sidebar-nav-projects"
        onClick={props.onOpenProjects}
        className={cn(ROW_CLASS_NAME, props.projectsActive && "bg-sidebar-row-selected")}
      >
        <FoldersIcon aria-hidden className={ICON_CLASS_NAME} />
        <span className="min-w-0 flex-1 truncate">{gt({ context: "sidebar menu" })`Projects`}</span>
      </button>
      <button
        type="button"
        aria-current={props.budsActive ? "page" : undefined}
        data-testid="sidebar-nav-buds"
        onClick={props.onOpenBuds}
        className={cn(ROW_CLASS_NAME, props.budsActive && "bg-sidebar-row-selected")}
      >
        <TriangleFaceIcon aria-hidden className={ICON_CLASS_NAME} />
        <span className="min-w-0 flex-1 truncate">{gt({ context: "sidebar menu" })`Buds`}</span>
      </button>
      <button
        type="button"
        aria-current={props.scheduledActive ? "page" : undefined}
        data-testid="sidebar-nav-scheduled"
        onClick={props.onOpenScheduled}
        className={cn(ROW_CLASS_NAME, props.scheduledActive && "bg-sidebar-row-selected")}
      >
        <ClockIcon aria-hidden className={ICON_CLASS_NAME} />
        <span className="min-w-0 flex-1 truncate">
          {gt({ context: "sidebar menu" })`Scheduled`}
        </span>
      </button>
    </nav>
  );
}
