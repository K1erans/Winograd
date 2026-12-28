import { useAtomValue } from "@effect/atom-react";
import type { AddonThreadProjection, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { PuzzleIcon } from "lucide-react";

import { addonName, shownAddonCommands } from "../addons/availability";
import { runAddonAction } from "../addons/effects";
import { useAddonSnapshot, useAddonWriteAccess } from "../addons/hooks";
import { addonEnvironment } from "../addons/state";
import {
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
} from "./CommandPalette.logic";

/** Prefix of an add-on's group value; the palette's `>` commands filter keeps only the Actions group. */
const ADDON_GROUP_PREFIX = "addon:";

const NO_PROJECTION = Atom.make<AddonThreadProjection | null>(null);

/** One group per add-on with commands to show; none while the environment has no add-ons running. */
export function useCommandPaletteAddonGroups(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}): CommandPaletteGroup[] {
  const { environmentId, threadId } = input;
  const snapshot = useAddonSnapshot(environmentId);

  const projection = useAtomValue(
    threadId === null
      ? NO_PROJECTION
      : addonEnvironment.threadProjectionAtom(environmentId, threadId),
  );

  const canWrite = useAddonWriteAccess(environmentId);

  if (snapshot === null || snapshot.commands.length === 0) return [];

  const commands = shownAddonCommands({
    snapshot,
    projection,
    hasThread: threadId !== null,
    canWrite,
  });

  const groups = new Map<string, CommandPaletteActionItem[]>();

  for (const command of commands) {
    const items = groups.get(command.addonId) ?? [];
    const name = addonName(snapshot, command.addonId);

    items.push({
      kind: "action",
      value: `${ADDON_GROUP_PREFIX}${environmentId}:${command.addonId}:${command.commandId}`,
      title: command.title,
      searchTerms: [command.title, name],
      icon: <PuzzleIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        const { commandId } = command;

        await runAddonAction(
          environmentId,
          command.addonId,
          threadId === null
            ? { kind: "command", commandId }
            : { kind: "command", commandId, threadId },
        );
      },
    });
    groups.set(command.addonId, items);
  }

  return [...groups].map(([addonId, items]) => ({
    value: `${ADDON_GROUP_PREFIX}${environmentId}:${addonId}`,
    label: addonName(snapshot, addonId),
    items,
  }));
}
