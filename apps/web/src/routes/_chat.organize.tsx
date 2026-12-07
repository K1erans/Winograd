import { createFileRoute } from "@tanstack/react-router";

import { OrganizePage } from "../components/organize/OrganizePage";
import { organizeSearchFromUrl } from "../components/organize/organizePage.logic";

function OrganizeRoute() {
  const { environment } = Route.useSearch();

  return <OrganizePage environment={environment} />;
}

export const Route = createFileRoute("/_chat/organize")({
  validateSearch: organizeSearchFromUrl,
  component: OrganizeRoute,
});
