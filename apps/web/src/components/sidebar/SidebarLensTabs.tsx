import { MessagesSquareIcon, ZapIcon } from "lucide-react";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export type SidebarLensValue = "threads" | "automations";

/** What the sidebar lists: threads, or the scheduled tasks that start them. */
export function SidebarLensTabs(props: {
  lens: SidebarLensValue;
  onChange: (lens: SidebarLensValue) => void;
}) {
  const gt = useGT();

  const tabs = [
    {
      value: "threads",
      label: gt("Threads", { $context: "sidebar tab" }),
      Icon: MessagesSquareIcon,
    },
    {
      value: "automations",
      label: gt("Automations", { $context: "sidebar tab" }),
      Icon: ZapIcon,
    },
  ] as const;

  return (
    <div
      role="group"
      aria-label={gt("Sidebar view")}
      data-testid="sidebar-lens-tabs"
      className="flex items-center rounded-md bg-sidebar-row-hover p-0.5"
    >
      {tabs.map(({ value, label, Icon }) => (
        <SharedTooltipTrigger
          key={value}
          render={
            <button
              type="button"
              aria-label={label}
              aria-pressed={props.lens === value}
              data-sidebar-lens={value}
              onClick={() => props.onChange(value)}
              className={cn(
                "grid h-6 w-7 cursor-pointer place-items-center rounded-sm text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                props.lens === value && "bg-sidebar text-sidebar-foreground shadow-xs",
              )}
            />
          }
          label={label}
        >
          <Icon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      ))}
    </div>
  );
}
