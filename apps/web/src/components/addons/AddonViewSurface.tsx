import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { useAddonSnapshot } from "../../addons/hooks";
import type { AddonViewSurface as AddonViewSurfaceTarget } from "../../rightPanelStore";
import { AddonViewFrame } from "./AddonViewFrame";
import { AddonViewUnavailable } from "./AddonViewPage";

/** An add-on's thread view in the right panel. */
export function AddonViewSurface({ surface }: { readonly surface: AddonViewSurfaceTarget }) {
  const environmentId = EnvironmentId.make(surface.environmentId);
  const snapshot = useAddonSnapshot(environmentId);

  const view = snapshot?.views.find(
    (entry) =>
      entry.addonId === surface.addonId &&
      entry.viewId === surface.viewId &&
      entry.scope === "thread",
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="truncate border-b px-3 py-2 text-sm font-medium">
        {view?.title ?? surface.title}
      </div>
      {view === undefined ? (
        <AddonViewUnavailable loading={snapshot === null} />
      ) : (
        <AddonViewFrame
          environmentId={environmentId}
          addonId={view.addonId}
          viewId={view.viewId}
          threadId={ThreadId.make(surface.threadId)}
        />
      )}
    </div>
  );
}
