import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { Predicate } from "effect";

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();

  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt("Reconnect {label} to set up its providers.", { label: scope.label })
          : gt("Connect an environment to set up its providers.")}
      </p>
    );
  }

  return (
    <ProviderSettingsPanel
      environmentId={environment.environmentId}
      {...(target.instanceId ? { instanceId: target.instanceId } : {})}
      projectIds={
        scope.kind === "project" || scope.kind === "checkout"
          ? scope.members
              .filter((member) => member.environmentId === environment.environmentId)
              .map((member) => member.id)
          : []
      }
      scoped
    />
  );
}

interface ProvidersSearch {
  environmentId?: EnvironmentId;
  instanceId?: ProviderInstanceId;
}

/** The address values this route reads, still unparsed. */
interface ProvidersSearchInput {
  readonly environmentId?: unknown;
  readonly instanceId?: unknown;
}

function validateProvidersSearch(raw: ProvidersSearchInput): ProvidersSearch {
  const search: ProvidersSearch = {};

  if (Predicate.isString(raw.environmentId) && raw.environmentId.trim()) {
    search.environmentId = EnvironmentId.make(raw.environmentId);
  }

  if (Predicate.isString(raw.instanceId) && raw.instanceId.trim()) {
    search.instanceId = ProviderInstanceId.make(raw.instanceId);
  }

  return search;
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: validateProvidersSearch,
  component: SettingsProvidersRoute,
});
