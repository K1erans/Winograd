import type { EnvironmentId } from "@t3tools/contracts";
import { T, useMessages } from "gt-react";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import {
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuSeparator,
} from "../ui/menu";
import { useAddonThreadDetailsItems } from "./AddonThreadDetailsRow";
import {
  isDefaultThreadDetailsOrder,
  isDefaultThreadDetailsVisibility,
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  RESET_THREAD_DETAILS_ITEMS,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";

/**
 * Menu body that shows and hides thread details items. The card's context menu and Settings share it.
 * Add-on rows come from `environmentId`'s add-ons; without one the menu lists only built-in items.
 */
export function ThreadDetailsItemsMenuItems({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const { items: addonItems, addonNames } = useAddonThreadDetailsItems(environmentId);

  const visibility = useClientSettings((settings) =>
    resolveThreadDetailsVisibility(settings, addonItems),
  );

  const order = useClientSettings((settings) => resolveThreadDetailsOrder(settings, addonItems));
  const m = useMessages();

  return (
    <>
      <MenuGroup>
        <MenuGroupLabel>
          <T>Show in thread details</T>
        </MenuGroupLabel>
        {THREAD_DETAILS_ITEMS.map((item) => (
          <MenuCheckboxItem
            key={item.id}
            checked={visibility[item.id]}
            onCheckedChange={(checked) =>
              updateClientSettings({
                threadDetailsItems: setThreadDetailsItem(getClientSettings(), item, checked),
              })
            }
          >
            {m(item.label)}
          </MenuCheckboxItem>
        ))}
      </MenuGroup>
      {addonItems.length > 0 ? (
        <MenuGroup>
          <MenuGroupLabel>
            <T>Add-ons</T>
          </MenuGroupLabel>
          {addonItems.map((item) => (
            <MenuCheckboxItem
              key={item.id}
              checked={visibility[item.id] ?? true}
              onCheckedChange={(checked) =>
                updateClientSettings({
                  threadDetailsItems: setThreadDetailsItem(getClientSettings(), item, checked),
                })
              }
            >
              <span className="flex min-w-0 items-center">
                <span className="truncate">{item.label}</span>
                <MenuItemDetail>{addonNames.get(item.addonId)}</MenuItemDetail>
              </span>
            </MenuCheckboxItem>
          ))}
        </MenuGroup>
      ) : null}
      <MenuSeparator />
      <MenuItem
        disabled={
          isDefaultThreadDetailsVisibility(visibility, addonItems) &&
          isDefaultThreadDetailsOrder(order, addonItems)
        }
        onClick={() => updateClientSettings(RESET_THREAD_DETAILS_ITEMS)}
      >
        <T>Reset to default</T>
      </MenuItem>
    </>
  );
}
