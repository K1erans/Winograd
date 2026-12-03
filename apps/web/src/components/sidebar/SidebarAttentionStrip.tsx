import { msg, useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { SidebarFolderDot } from "./sidebarView.logic";

const BADGE_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const DOT_WORD = {
  attention: msg("needs you", { $context: "project status in the sidebar attention strip" }),
  failed: msg("failed", { $context: "project status in the sidebar attention strip" }),
  unread: msg("done", { $context: "project status in the sidebar attention strip" }),
  working: msg("working", { $context: "project status in the sidebar attention strip" }),
} as const;

export interface SidebarAttentionProject {
  readonly key: string;
  readonly project: ProjectFaviconProject;
  readonly projectName: string;
  readonly dot: SidebarFolderDot;
  readonly threadTitle: string;
}

/**
 * Projects whose live threads call for something, the most urgent first. A click opens that
 * project's most urgent thread. Nothing renders while no project calls for anything.
 */
export function SidebarAttentionStrip(props: {
  projects: readonly SidebarAttentionProject[];
  onOpen: (key: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();

  if (props.projects.length === 0) return null;

  return (
    <div
      data-testid="sidebar-attention-strip"
      role="group"
      aria-label={gt("Projects that need a look")}
      className="flex min-w-0 items-center gap-0.5 overflow-hidden px-2 pt-1"
    >
      <span className="me-1 shrink-0 text-2xs text-sidebar-muted-foreground">
        {gt("Needs a look")}
      </span>
      {props.projects.map((entry) => {
        const label = gt("{project}, {status}: {thread}", {
          project: entry.projectName,
          status: m(DOT_WORD[entry.dot]),
          thread: entry.threadTitle,
        });

        return (
          <SharedTooltipTrigger
            key={entry.key}
            render={
              <button
                type="button"
                data-attention-project={entry.key}
                data-status-dot={entry.dot}
                aria-label={label}
                onClick={() => props.onOpen(entry.key)}
                className="relative grid size-7 shrink-0 cursor-pointer place-items-center rounded-md outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
            label={label}
          >
            <ProjectFavicon project={entry.project} className="size-4" />
            <span
              aria-hidden
              className={cn(
                "absolute right-1 bottom-1 size-2 rounded-full ring-2 ring-sidebar",
                BADGE_CLASS_NAME[entry.dot],
              )}
            />
          </SharedTooltipTrigger>
        );
      })}
    </div>
  );
}
