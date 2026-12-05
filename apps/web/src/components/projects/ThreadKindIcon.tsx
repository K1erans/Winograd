import type { ThreadKind } from "@t3tools/client-runtime/state/thread-kind";
import { useGT } from "gt-react";
import { CodeXmlIcon, MessageSquareIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function useThreadKindLabel(kind: ThreadKind): string;
export function useThreadKindLabel(kind: ThreadKind | null): string | null;
export function useThreadKindLabel(kind: ThreadKind | null) {
  const gt = useGT();

  if (kind === null) return null;

  return kind === "work" ? gt("Work thread") : gt("Discussion");
}

export function ThreadKindIcon(props: { kind: ThreadKind; className?: string }) {
  const label = useThreadKindLabel(props.kind);
  const Icon = props.kind === "work" ? CodeXmlIcon : MessageSquareIcon;

  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          data-testid={`thread-kind-${props.kind}`}
          className="inline-flex shrink-0 items-center"
        />
      }
      label={label}
    >
      <Icon aria-hidden className={cn("size-4 text-muted-foreground", props.className)} />
    </SharedTooltipTrigger>
  );
}
