import type {
  AddonCatalogEntry,
  AddonId,
  AddonSettingsForm as AddonSettingsFormValues,
  AddonSnapshot,
  EnvironmentId,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { Predicate } from "effect";
import { T, useGT, useMessages } from "gt-react";
import { EllipsisIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import {
  useAddonSnapshot,
  useCanEditAddonSettings,
  useCanManageAddons,
  useSetAddonEnabled,
} from "../../../addons/hooks";
import { formatEnvironmentQueryError } from "../../../state/query";
import { AddonViewFrame } from "../../addons/AddonViewFrame";
import { ManagedControl } from "../../ManagedPolicy";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../ui/menu";
import { Switch } from "../../ui/switch";
import { toastManager } from "../../ui/toast";
import { useSettingsScope } from "../SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { AddonSettingsForm } from "./AddonSettingsForm";
import { addonContributionSummary, addonStateView } from "./addons.logic";
import { useAddonDialogs } from "./useAddonDialogs";

/** The id an iframe settings page is published under. */
const SETTINGS_VIEW_ID = ":settings";

const addonRowId = (id: AddonId) => `addon-${id}`;

/** Settings → Add-ons: the add-ons of the environment the settings page is showing. */
export function AddonsSettingsPanel() {
  const searchableSetting = useSearchableSetting();
  const { environment } = useSettingsScope();

  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection {...searchableSetting("addons")}>
          <SettingsRow title={<T>No environment is connected</T>} />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  return (
    <EnvironmentAddons key={environment.environmentId} environmentId={environment.environmentId} />
  );
}

function EnvironmentAddons({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const navigate = useNavigate();
  const snapshot = useAddonSnapshot(environmentId);
  const canManage = useCanManageAddons(environmentId);
  const canEditSettings = useCanEditAddonSettings(environmentId);

  const dialogs = useAddonDialogs({
    environmentId,
    // The hash scrolls to the new row and pulses it once it shows up in the list.
    onInstalled: (id) =>
      void navigate({
        hash: addonRowId(id),
        replace: true,
        resetScroll: false,
        hashScrollIntoView: false,
        state: { settingsTargetHighlight: true },
      }),
  });

  const lackingPermission = canManage
    ? undefined
    : gt`This connection lacks permission to install or change add-ons on this environment.`;

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...searchableSetting("addons")}
        headerAction={
          snapshot?.availability === "on" ? (
            <ManagedControl reason={lackingPermission}>
              <Button size="sm" variant="outline" onClick={dialogs.install}>
                <PlusIcon aria-hidden />
                <T>Add add-on</T>
              </Button>
            </ManagedControl>
          ) : null
        }
      >
        {snapshot === null ? (
          <SettingsRow
            title={<T>Loading add-ons…</T>}
            role="status"
            aria-live="polite"
            aria-busy="true"
          />
        ) : snapshot.availability !== "on" ? (
          <OffState availability={snapshot.availability} />
        ) : snapshot.addons.length === 0 ? (
          <SettingsRow
            title={<T>No add-ons yet</T>}
            description={<T>Add one by pasting its code.</T>}
          />
        ) : (
          snapshot.addons.map((entry) => (
            <AddonRow
              key={entry.id}
              environmentId={environmentId}
              entry={entry}
              snapshot={snapshot}
              canManage={canManage}
              canEditSettings={canEditSettings}
              lackingPermission={lackingPermission}
              dialogs={dialogs}
            />
          ))
        )}
      </SettingsSection>
      {dialogs.dialog}
    </SettingsPageContainer>
  );
}

function OffState({ availability }: { readonly availability: AddonSnapshot["availability"] }) {
  if (availability === "off-by-flag") {
    return (
      <SettingsRow
        title={<T>Add-ons are turned off for this server</T>}
        description={
          <T>
            It was started with <code>--no-addons</code> or <code>T3CODE_ADDONS_OFF</code>, so no
            add-on loads. Restart it without either to use add-ons.
          </T>
        }
      />
    );
  }

  return (
    <SettingsRow
      title={<T>Turn on Add-ons in Labs</T>}
      description={<T>Add-ons are off for this environment, so none load and none can be added.</T>}
      control={
        <Button
          size="sm"
          variant="outline"
          render={<Link to="/settings/labs" hash="addons-beta" />}
        >
          <T>Open Labs</T>
        </Button>
      }
    />
  );
}

function AddonRow({
  environmentId,
  entry,
  snapshot,
  canManage,
  canEditSettings,
  lackingPermission,
  dialogs,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: AddonCatalogEntry;
  readonly snapshot: AddonSnapshot;
  readonly canManage: boolean;
  readonly canEditSettings: boolean;
  readonly lackingPermission: string | undefined;
  readonly dialogs: ReturnType<typeof useAddonDialogs>;
}) {
  const gt = useGT();
  const m = useMessages();
  const setEnabled = useSetAddonEnabled();
  const [expanded, setExpanded] = useState(false);
  const [toggling, setToggling] = useState(false);
  const state = addonStateView(entry.state, m);
  const summary = addonContributionSummary(entry.contributes, m);
  const ref = { id: entry.id, name: entry.name };

  const toggle = async (enabled: boolean) => {
    setToggling(true);
    const result = await setEnabled({ environmentId, input: { id: entry.id, enabled } });
    setToggling(false);

    // A refusal comes back as a result; a failed request was already reported by the command.
    if (Predicate.isTagged(result, "Success") && !result.value.ok) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't change ${{ name: entry.name }}`,
        description: result.value.message,
      });
    } else if (Predicate.isTagged(result, "Failure")) {
      toastManager.add({
        type: "error",
        title: gt`Couldn't change ${{ name: entry.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };

  return (
    <SettingsRow
      id={addonRowId(entry.id)}
      title={entry.name}
      description={entry.description}
      status={
        <div className="grid gap-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Badge variant={state.variant}>{state.label}</Badge>
            {summary.length > 0 ? <span>{summary.join(" · ")}</span> : null}
          </div>
          {state.detail !== null ? (
            <p className="font-mono whitespace-pre-wrap text-destructive-foreground">
              {state.detail}
            </p>
          ) : null}
          {state.runningLastGood ? (
            <p>
              <T>Still running the last good version.</T>
            </p>
          ) : null}
        </div>
      }
      control={
        <div className="flex items-center gap-2">
          {entry.settingsPage === null ? null : (
            <Button
              size="sm"
              variant="outline"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              <T>Settings</T>
            </Button>
          )}
          <ManagedControl reason={lackingPermission}>
            <Switch
              checked={entry.enabled}
              disabled={toggling}
              aria-label={gt`Turn ${{ name: entry.name }} on`}
              onCheckedChange={(checked) => void toggle(checked)}
            />
          </ManagedControl>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`More for ${{ name: entry.name }}`}
                />
              }
            >
              <EllipsisIcon aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => dialogs.viewSource(ref)}>
                <T>View source</T>
              </MenuItem>
              <MenuItem onClick={() => void dialogs.viewLogs(ref)}>
                <T>Logs</T>
              </MenuItem>
              <MenuSeparator />
              <MenuItem disabled={!canManage} onClick={() => dialogs.editSource(ref)}>
                <T>Edit source</T>
              </MenuItem>
              <MenuItem
                variant="destructive"
                disabled={!canManage}
                onClick={() => dialogs.remove(ref)}
              >
                <T>Remove</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      }
    >
      {expanded ? (
        <AddonSettingsPage
          environmentId={environmentId}
          entry={entry}
          snapshot={snapshot}
          canEditSettings={canEditSettings}
        />
      ) : null}
    </SettingsRow>
  );
}

function AddonSettingsPage({
  environmentId,
  entry,
  snapshot,
  canEditSettings,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: AddonCatalogEntry;
  readonly snapshot: AddonSnapshot;
  readonly canEditSettings: boolean;
}) {
  if (entry.settingsPage === "iframe") {
    const hasPage = snapshot.views.some(
      (view) => view.addonId === entry.id && view.viewId === SETTINGS_VIEW_ID,
    );

    return hasPage ? (
      <div className="my-2 h-96 overflow-hidden rounded-lg border border-border/60">
        <AddonViewFrame
          environmentId={environmentId}
          addonId={entry.id}
          viewId={SETTINGS_VIEW_ID}
          className="size-full"
        />
      </div>
    ) : (
      <p className="py-2 text-xs text-muted-foreground">
        <T>Turn the add-on on, and fix any error above, to open its settings.</T>
      </p>
    );
  }

  const form: AddonSettingsFormValues | undefined = snapshot.settings.find(
    (candidate) => candidate.addonId === entry.id,
  );

  if (form === undefined || form.values.length === 0) {
    return (
      <p className="py-2 text-xs text-muted-foreground">
        <T>This add-on has no settings.</T>
      </p>
    );
  }

  return <AddonSettingsForm environmentId={environmentId} form={form} canEdit={canEditSettings} />;
}
