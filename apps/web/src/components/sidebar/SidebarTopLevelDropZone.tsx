import { T } from "gt-react";
import { ArrowUpToLineIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import type { SidebarFolderDrag } from "./useSidebarProjectNesting";

/** Shown above the project folders while a sub-project is dragged; a drop takes it out of its parent. */
export function SidebarTopLevelDropZone(props: {
  zone: Pick<SidebarFolderDrag, "dropTarget" | "onDragOver" | "onDragLeave" | "onDrop">;
}) {
  const { zone } = props;

  return (
    <li
      data-testid="sidebar-project-top-level-drop"
      data-drop-target={zone.dropTarget ? "true" : undefined}
      className={cn(
        "mb-1 flex h-9 list-none items-center gap-2.5 rounded-(--control-radius) border border-dashed border-sidebar-border px-(--sidebar-row-content-inset) text-sm text-sidebar-muted-foreground",
        zone.dropTarget && "border-primary bg-sidebar-row-hover text-sidebar-foreground",
      )}
      onDragOver={zone.onDragOver}
      onDragLeave={zone.onDragLeave}
      onDrop={zone.onDrop}
    >
      <ArrowUpToLineIcon aria-hidden className="size-4 shrink-0" />
      <T>Move to top level</T>
    </li>
  );
}
