import type { AddonId, AddonRowDescriptor, ClientSettings } from "@t3tools/contracts";
import { arrayMove } from "@dnd-kit/sortable";
import { msg } from "gt-react";

// Ids are stored in client settings, so never rename one.
export const THREAD_DETAILS_ITEMS = [
  { id: "environment", label: msg("Environment and worktree"), defaultVisible: true },
  { id: "openIn", label: msg("Open in editor"), defaultVisible: true },
  { id: "scripts", label: msg("Project scripts"), defaultVisible: true },
  { id: "branch", label: msg("Branch and pull request"), defaultVisible: true },
  { id: "gitActions", label: msg("Git actions"), defaultVisible: true },
  {
    id: "changes",
    label: msg({ context: "thread details item: version control changes" })`Changes`,
    defaultVisible: true,
  },
  {
    id: "servers",
    label: msg({ context: "thread details item: running dev servers" })`Servers`,
    defaultVisible: true,
  },
  { id: "automations", label: msg("Automations"), defaultVisible: true },
  {
    id: "lineage",
    label: msg({ context: "thread details item: parent and child agents" })`Lineage`,
    defaultVisible: true,
  },
  { id: "sideChats", label: msg("Side chats"), defaultVisible: true },
  { id: "tasks", label: msg("Agent tasks"), defaultVisible: false },
  { id: "usage", label: msg("Usage limits"), defaultVisible: false },
  { id: "context", label: msg("Context window"), defaultVisible: false },
  {
    id: "machineLoad",
    label: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
    defaultVisible: false,
  },
] as const;

export type ThreadDetailsItemId = (typeof THREAD_DETAILS_ITEMS)[number]["id"];

/** Built-in ids are always set; an add-on row's id is set only for rows passed to the resolver. */
export type ThreadDetailsVisibility = Readonly<Record<ThreadDetailsItemId, boolean>> &
  Readonly<Record<string, boolean>>;

type ThreadDetailsItem = { readonly id: string; readonly defaultVisible: boolean };

/** A row an add-on contributes. Its id is stored in the same settings as the built-in ids. */
export interface AddonThreadDetailsItem {
  readonly id: string;
  readonly addonId: AddonId;
  readonly rowId: string;
  readonly label: string;
  readonly defaultVisible: true;
}

export function addonThreadDetailsItemId(addonId: AddonId, rowId: string) {
  return `addon:${addonId}:${rowId}`;
}

/** One item per row descriptor; a repeated id keeps its first row. */
export function resolveAddonThreadDetailsItems(
  rows: ReadonlyArray<AddonRowDescriptor>,
): ReadonlyArray<AddonThreadDetailsItem> {
  const items = new Map<string, AddonThreadDetailsItem>();

  for (const row of rows) {
    const id = addonThreadDetailsItemId(row.addonId, row.rowId);

    if (!items.has(id)) {
      items.set(id, {
        id,
        addonId: row.addonId,
        rowId: row.rowId,
        label: row.label,
        defaultVisible: true,
      });
    }
  }

  return [...items.values()];
}

type ThreadDetailsItemSettings = Pick<
  ClientSettings,
  "threadDetailsItems" | "threadDetailsUsageEnabled"
>;

// People who turned on the retired Labs toggle keep Usage and Context until they change them here.
function defaultVisible(item: ThreadDetailsItem, settings: ThreadDetailsItemSettings) {
  return item.id === "usage" || item.id === "context"
    ? settings.threadDetailsUsageEnabled
    : item.defaultVisible;
}

export function resolveThreadDetailsVisibility(
  settings: ThreadDetailsItemSettings,
  addonItems: ReadonlyArray<AddonThreadDetailsItem>,
): ThreadDetailsVisibility {
  // SAFETY: the entries cover every thread details item id exactly once.
  return Object.fromEntries(
    [...THREAD_DETAILS_ITEMS, ...addonItems].map((item) => [
      item.id,
      settings.threadDetailsItems[item.id] ?? defaultVisible(item, settings),
    ]),
  ) as ThreadDetailsVisibility;
}

/** Stores only choices that differ from the default, so a later default change reaches everyone else. */
export function setThreadDetailsItem(
  settings: ThreadDetailsItemSettings,
  item: ThreadDetailsItem,
  visible: boolean,
): ClientSettings["threadDetailsItems"] {
  const { [item.id]: _previous, ...rest } = settings.threadDetailsItems;

  return visible === defaultVisible(item, settings) ? rest : { ...rest, [item.id]: visible };
}

export function isDefaultThreadDetailsVisibility(
  visibility: ThreadDetailsVisibility,
  addonItems: ReadonlyArray<AddonThreadDetailsItem>,
) {
  return [...THREAD_DETAILS_ITEMS, ...addonItems].every(
    (item) => visibility[item.id] === item.defaultVisible,
  );
}

// The card's movable blocks. A block in a group shares one section with group neighbors next to it.
// Ids are stored in client settings, so never rename one.
export const THREAD_DETAILS_BLOCKS = [
  { id: "environment", group: "workspace", label: msg("Environment and worktree") },
  { id: "openIn", group: "workspace", label: msg("Open in editor") },
  { id: "scripts", group: "workspace", label: msg("Project scripts") },
  { id: "branch", group: "versionControl", label: msg("Branch and pull request") },
  { id: "git", group: "versionControl", label: msg("Git actions") },
  { id: "repositories", group: "versionControl", label: msg("Repositories") },
  {
    id: "servers",
    group: null,
    label: msg({ context: "thread details item: running dev servers" })`Servers`,
  },
  { id: "automations", group: null, label: msg("Automations") },
  { id: "relationships", group: null, label: msg("Lineage and side chats") },
  { id: "tasks", group: null, label: msg("Agent tasks") },
  { id: "usage", group: null, label: msg("Usage limits") },
  { id: "context", group: null, label: msg("Context window") },
  {
    id: "machineLoad",
    group: null,
    label: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
  },
] as const;

export type ThreadDetailsBlockId = (typeof THREAD_DETAILS_BLOCKS)[number]["id"];

const DEFAULT_BLOCK_ORDER: ReadonlyArray<string> = THREAD_DETAILS_BLOCKS.map((block) => block.id);

/**
 * Saved order first; a block it never mentions, such as one added later, keeps its default neighbor.
 * An add-on row it never mentions goes last, and a saved id of an add-on that is gone is ignored.
 */
export function resolveThreadDetailsOrder(
  settings: Pick<ClientSettings, "threadDetailsOrder">,
  addonItems: ReadonlyArray<AddonThreadDetailsItem>,
): ReadonlyArray<string> {
  const addonIds = addonItems.map((item) => item.id);

  const order = [
    ...new Set(
      settings.threadDetailsOrder.filter(
        (id) => DEFAULT_BLOCK_ORDER.includes(id) || addonIds.includes(id),
      ),
    ),
  ];

  DEFAULT_BLOCK_ORDER.forEach((id, index) => {
    if (order.includes(id)) return;
    const previous = DEFAULT_BLOCK_ORDER[index - 1];
    order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, id);
  });

  for (const id of addonIds) if (!order.includes(id)) order.push(id);

  return order;
}

/** Moves a block to where `target` is; an order equal to the default saves as `[]`. */
export function moveThreadDetailsBlock(
  order: ReadonlyArray<string>,
  id: string,
  target: string,
  addonItems: ReadonlyArray<AddonThreadDetailsItem>,
): ClientSettings["threadDetailsOrder"] {
  const next = arrayMove([...order], order.indexOf(id), order.indexOf(target));

  return isDefaultThreadDetailsOrder(next, addonItems) ? [] : next;
}

export function isDefaultThreadDetailsOrder(
  order: ReadonlyArray<string>,
  addonItems: ReadonlyArray<AddonThreadDetailsItem>,
) {
  return order.join() === [...DEFAULT_BLOCK_ORDER, ...addonItems.map((item) => item.id)].join();
}

/** Also clears the retired Labs flag, so Usage and Context return to off. */
export const RESET_THREAD_DETAILS_ITEMS = {
  threadDetailsItems: {},
  threadDetailsOrder: [],
  threadDetailsUsageEnabled: false,
} satisfies Partial<ClientSettings>;
