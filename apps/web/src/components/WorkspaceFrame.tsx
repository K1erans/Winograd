import type { ComponentProps } from "react";

import { cn } from "../lib/utils";

/**
 * The workspace content panel. Draws a straight top border under the page header
 * and a vertical divider beside the expanded sidebar.
 */
export function WorkspaceFrame({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-workspace-frame=""
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-border bg-background md:[[data-sidebar-state=expanded]_&]:border-l",
        className,
      )}
      {...props}
    />
  );
}
