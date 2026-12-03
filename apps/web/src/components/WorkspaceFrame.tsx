import type { ComponentProps } from "react";

import { cn } from "../lib/utils";

/**
 * The framed panel under a page's header. The sidebar and header share one surface
 * around it; its top and left edges meet in a rounded corner while the sidebar is open.
 */
export function WorkspaceFrame({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-workspace-frame=""
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-foreground/25 bg-background md:[[data-sidebar-state=expanded]_&]:rounded-tl-3xl md:[[data-sidebar-state=expanded]_&]:border-l",
        className,
      )}
      {...props}
    />
  );
}
