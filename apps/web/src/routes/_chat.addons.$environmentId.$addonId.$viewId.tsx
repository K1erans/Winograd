import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";

import { AddonViewPage } from "../components/addons/AddonViewPage";

export const Route = createFileRoute("/_chat/addons/$environmentId/$addonId/$viewId")({
  component: AddonViewRouteView,
});

function AddonViewRouteView() {
  const params = Route.useParams();

  return (
    <AddonViewPage
      key={`${params.environmentId}:${params.addonId}:${params.viewId}`}
      environmentId={EnvironmentId.make(params.environmentId)}
      addonId={params.addonId}
      viewId={params.viewId}
    />
  );
}
