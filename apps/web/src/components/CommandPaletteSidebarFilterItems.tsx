import { isDefaultThreadListFilter } from "@t3tools/client-runtime/state/thread-list-filter";
import { T, useGT } from "gt-react";
import { CodeXmlIcon, MessagesSquareIcon, RotateCcwIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import {
  resetSidebarFilters,
  setSidebarMode,
  useSidebarMode,
  useSidebarViewFilter,
  type SidebarMode,
} from "./sidebar/sidebarViewFilter";

export function useCommandPaletteSidebarFilterItems(): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const [filter] = useSidebarViewFilter();
  const [mode] = useSidebarMode();

  const current = (item: SidebarMode) =>
    mode === item ? (
      <span className="text-xs text-muted-foreground/70">
        <T context="the theme or mode in use now">Current</T>
      </span>
    ) : undefined;

  return [
    {
      kind: "action",
      value: "action:sidebar-mode-chat",
      searchTerms: ["sidebar", "mode", "chat", "chats", "no project", "switch"],
      title: gt("Switch to Chat", {
        $context: "command, sidebar mode for threads without a project",
      }),
      icon: <MessagesSquareIcon className={ITEM_ICON_CLASS} />,
      titleTrailingContent: current("chat"),
      shortcutCommand: "sidebar.chatMode",
      run: async () => setSidebarMode("chat"),
    },
    {
      kind: "action",
      value: "action:sidebar-mode-work",
      searchTerms: ["sidebar", "mode", "work", "projects", "code", "switch"],
      title: gt("Switch to Work", { $context: "command, sidebar mode for threads in a project" }),
      icon: <CodeXmlIcon className={ITEM_ICON_CLASS} />,
      titleTrailingContent: current("work"),
      shortcutCommand: "sidebar.workMode",
      run: async () => setSidebarMode("work"),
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
