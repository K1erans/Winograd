import { CodeXmlIcon, MessagesSquareIcon } from "lucide-react";
import { useGT } from "gt-react";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import type { SidebarMode } from "./sidebarViewFilter";

export function SidebarModeToggle({
  mode,
  onModeChange,
  onBackdrop,
}: {
  mode: SidebarMode;
  onModeChange: (mode: SidebarMode) => void;
  onBackdrop: boolean;
}) {
  const gt = useGT();
  const chatLabel = gt("Chat", { $context: "sidebar mode, threads without a project" });
  const workLabel = gt("Work", { $context: "sidebar mode, threads in a project" });

  return (
    <ToggleGroup
      aria-label={gt("Sidebar mode")}
      variant={onBackdrop ? "media-segmented" : "segmented"}
      className="shrink-0 [-webkit-app-region:no-drag]"
      value={[mode]}
      onValueChange={(value) => {
        const next = value[0];

        if ((next === "chat" || next === "work") && next !== mode) onModeChange(next);
      }}
    >
      <SharedTooltipTrigger
        render={<Toggle aria-label={chatLabel} value="chat" />}
        label={chatLabel}
        side="bottom"
      >
        <MessagesSquareIcon className="size-3.5" />
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        render={<Toggle aria-label={workLabel} value="work" />}
        label={workLabel}
        side="bottom"
      >
        <CodeXmlIcon className="size-3.5" />
      </SharedTooltipTrigger>
    </ToggleGroup>
  );
}
