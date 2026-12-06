import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();

  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to set up its providers.`
          : gt`Connect an environment to set up its providers.`}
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
  instanceId?: ProviderInstanceId | undefined;
}

/** The address values this route reads, still unparsed. */
interface ProvidersSearchInput {
  readonly environmentId?: unknown;
  readonly instanceId?: unknown;
}

function validateProvidersSearch(raw: ProvidersSearchInput): ProvidersSearch {
  const search: ProvidersSearch = {
    // An explicit undefined stops an invalid raw id from surviving the router's search merge.
    instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
  };

  const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));

  if (environmentId) search.environmentId = environmentId;

  return search;
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: validateProvidersSearch,
  component: SettingsProvidersRoute,
});
