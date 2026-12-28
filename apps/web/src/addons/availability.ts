import type {
  AddonCommandDescriptor,
  AddonDesktopMenuDescriptor,
  AddonSnapshot,
  AddonThreadProjection,
} from "@t3tools/contracts";

export interface AddonShownContext {
  readonly snapshot: AddonSnapshot;
  /** The shown thread's projection; null while loading or when no thread is shown. */
  readonly projection: AddonThreadProjection | null;
  /** Whether a thread is shown; thread-scoped entries need one. */
  readonly hasThread: boolean;
  readonly canWrite: boolean;
}

function isShown(
  entry: AddonCommandDescriptor | AddonDesktopMenuDescriptor,
  kind: "command" | "menu",
  id: string,
  context: AddonShownContext,
): boolean {
  if (entry.scope === "global") return true;

  if (!context.hasThread) return false;

  if (!entry.conditional) return true;

  return (
    context.projection?.available.some(
      (available) =>
        available.kind === kind && available.addonId === entry.addonId && available.id === id,
    ) ?? false
  );
}

export function addonName(snapshot: AddonSnapshot, addonId: string): string {
  return snapshot.addons.find((addon) => addon.id === addonId)?.name ?? addonId;
}

/** Commands the palette lists: write ones hide from read-only sessions, conditional ones until their input is non-null. */
export function shownAddonCommands(context: AddonShownContext): AddonCommandDescriptor[] {
  return context.snapshot.commands.filter(
    (command) =>
      (command.access === "read" || context.canWrite) &&
      isShown(command, "command", command.commandId, context),
  );
}

export interface AddonMenuEntry {
  readonly key: string;
  readonly label: string;
  readonly enabled: boolean;
}

export const addonMenuKey = (environmentId: string, addonId: string, itemId: string) =>
  `${environmentId}|${addonId}|${itemId}`;

/** Splits at the first two bars; an item id may contain more. */
export function parseAddonMenuKey(key: string) {
  const first = key.indexOf("|");
  const second = key.indexOf("|", first + 1);

  if (first <= 0 || second <= first + 1 || second === key.length - 1) return null;

  return {
    environmentId: key.slice(0, first),
    addonId: key.slice(first + 1, second),
    itemId: key.slice(second + 1),
  };
}

// The desktop shell refuses the whole menu past these (apps/desktop addonMenu.ts).
const MAX_MENU_ITEMS = 50;
const MAX_MENU_KEY_LENGTH = 512;
const MAX_MENU_LABEL_LENGTH = 200;

const fitLabel = (label: string) =>
  label.length <= MAX_MENU_LABEL_LENGTH ? label : `${label.slice(0, MAX_MENU_LABEL_LENGTH - 1)}…`;

/** Menu items for the desktop shell: write ones stay but disable for read-only sessions. */
export function addonMenuEntries(
  environmentId: string,
  context: AddonShownContext,
): AddonMenuEntry[] {
  return context.snapshot.desktopMenu
    .filter((item) => isShown(item, "menu", item.itemId, context))
    .map((item) => ({
      key: addonMenuKey(environmentId, item.addonId, item.itemId),
      label: fitLabel(`${addonName(context.snapshot, item.addonId)}: ${item.label}`),
      enabled: item.access === "read" || context.canWrite,
    }))
    .filter((entry) => entry.key.length <= MAX_MENU_KEY_LENGTH)
    .slice(0, MAX_MENU_ITEMS);
}
