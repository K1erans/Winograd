import { T } from "gt-react";

import { isElectron } from "../../env";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceFrame } from "../WorkspaceFrame";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { TriangleFaceIcon } from "./TriangleFaceIcon";

export function BudsPage() {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        <WorkspacePageHeader electron={isElectron} className="gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted">
            <TriangleFaceIcon aria-hidden className="size-3.5 text-muted-foreground" />
          </span>
          <h1 className="shrink-0 text-sm font-semibold">
            <T>Buds</T>
          </h1>
        </WorkspacePageHeader>
        <WorkspaceFrame>
          <ScrollArea className="min-h-0 flex-1" observeContent>
            <WorkspacePageContainer className="gap-8 pt-8">
              <Empty>
                <EmptyHeader>
                  <TriangleFace />
                  <EmptyTitle>
                    <T>Nothing here yet</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>Buds is coming soon.</T>
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            </WorkspacePageContainer>
          </ScrollArea>
        </WorkspaceFrame>
      </div>
    </SidebarInset>
  );
}

function TriangleFace() {
  return (
    <svg aria-hidden viewBox="0 0 120 108" className="mb-2 size-28 text-foreground">
      <path
        d="M60 6 L114 100 H6 Z"
        className="fill-muted stroke-current"
        strokeWidth="4"
        strokeLinejoin="round"
      />
      <circle cx="47" cy="64" r="5" className="fill-current" />
      <circle cx="73" cy="64" r="5" className="fill-current" />
      <path
        d="M46 80 Q60 92 74 80"
        fill="none"
        className="stroke-current"
        strokeWidth="4"
        strokeLinecap="round"
      />
    </svg>
  );
}
