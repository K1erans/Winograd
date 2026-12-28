import type { EnvironmentId } from "@t3tools/contracts";
import { T } from "gt-react";

import { useAddonSnapshot } from "../../addons/hooks";
import { isElectron } from "../../env";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { WorkspaceFrame } from "../WorkspaceFrame";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { AddonViewFrame } from "./AddonViewFrame";

export function AddonViewUnavailable(props: { readonly loading: boolean }) {
  return (
    <div className="flex flex-1 items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
      {props.loading ? (
        <>
          <Spinner size="sm" tone="muted" />
          <T>Loading</T>
        </>
      ) : (
        <T>This add-on view is not available.</T>
      )}
    </div>
  );
}

/** An add-on's global view, shown as a page. */
export function AddonViewPage(props: {
  readonly environmentId: EnvironmentId;
  readonly addonId: string;
  readonly viewId: string;
}) {
  const snapshot = useAddonSnapshot(props.environmentId);

  const view = snapshot?.views.find(
    (entry) =>
      entry.addonId === props.addonId &&
      entry.viewId === props.viewId &&
      entry.scope === "global" &&
      entry.slot === "page",
  );

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        <WorkspacePageHeader electron={isElectron} />
        <WorkspaceFrame>
          <div className="flex min-h-0 flex-1 flex-col">
            {view ? (
              <>
                <h1 className="truncate px-6 pt-6 pb-4 text-xl font-semibold">{view.title}</h1>
                <AddonViewFrame
                  environmentId={props.environmentId}
                  addonId={view.addonId}
                  viewId={view.viewId}
                />
              </>
            ) : (
              <AddonViewUnavailable loading={snapshot === null} />
            )}
          </div>
        </WorkspaceFrame>
      </div>
    </SidebarInset>
  );
}
