import { isDefaultThreadListFilter } from "@t3tools/client-runtime/state/thread-list-filter";
import { T, useGT } from "gt-react";
import { FolderIcon, LayersIcon, MessageSquareIcon, RotateCcwIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import {
  resetSidebarFilters,
  setSidebarShow,
  useSidebarViewFilter,
} from "./sidebar/sidebarViewFilter";

export function useCommandPaletteSidebarFilterItems(): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const [filter] = useSidebarViewFilter();

  const current = (show: typeof filter.show) =>
    filter.show === show ? (
      <span className="text-xs text-muted-foreground/70">
        <T context="the theme or mode in use now">Current</T>
      </span>
    ) : undefined;

  return [
    {
      kind: "action",
      value: "action:sidebar-show-chats",
      searchTerms: ["sidebar", "filter", "chats", "show", "no project"],
      title: gt("Show chats in sidebar"),
      icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
      titleTrailingContent: current("chats"),
      run: async () => setSidebarShow("chats"),
    },
    {
      kind: "action",
      value: "action:sidebar-show-projects",
      searchTerms: ["sidebar", "filter", "projects", "show", "work"],
      title: gt("Show projects in sidebar"),
      icon: <FolderIcon className={ITEM_ICON_CLASS} />,
      titleTrailingContent: current("projects"),
      run: async () => setSidebarShow("projects"),
    },
    {
      kind: "action",
      value: "action:sidebar-show-everything",
      searchTerms: ["sidebar", "filter", "everything", "all", "show", "chats", "projects"],
      title: gt("Show everything in sidebar"),
      icon: <LayersIcon className={ITEM_ICON_CLASS} />,
      titleTrailingContent: current("everything"),
      run: async () => setSidebarShow("everything"),
    },
    {
      kind: "action",
      value: "action:sidebar-reset-filters",
      searchTerms: ["sidebar", "filter", "reset", "clear", "defaults"],
      title: gt("Reset sidebar filters"),
      icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
      disabled: isDefaultThreadListFilter(filter),
      run: async () => resetSidebarFilters(),
    },
  ];
}
