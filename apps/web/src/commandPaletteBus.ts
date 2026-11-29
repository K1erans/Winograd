import type { EnvironmentId, PullRequestLinkedThreadsResult } from "@t3tools/contracts";

import type { DraftId } from "./composerDraftStore";
import { CommandPaletteUiAction } from "./components/CommandPalette.logic";
import { dispatchCommandPalette, isCommandPaletteMounted } from "./commandPaletteStore";

export interface CommandPaletteLinkedThreads {
  readonly environmentId: EnvironmentId;
  readonly threads: PullRequestLinkedThreadsResult["threads"];
}

export interface CommandPaletteOpenDetail {
  readonly open?: "add-project" | "new-thread-in";
  /** With add-project: the draft the new project is picked for. */
  readonly draftId?: DraftId | null;
  readonly query?: string;
  readonly linkedThreads?: CommandPaletteLinkedThreads;
}

export function openCommandPalette(detail: CommandPaletteOpenDetail = {}): void {
  // With no palette on screen (e.g. /pair) the request is dropped; kept in the
  // store, it would pop a stale palette once the app shell mounts.
  if (!isCommandPaletteMounted()) return;

  if (detail.open === "new-thread-in") {
    dispatchCommandPalette(CommandPaletteUiAction.OpenNewThreadIn());
  } else if (detail.open === "add-project") {
    dispatchCommandPalette(
      detail.draftId
        ? CommandPaletteUiAction.OpenAddProject({ draftId: detail.draftId })
        : CommandPaletteUiAction.OpenAddProject({}),
    );
  } else if (detail.query !== undefined) {
    dispatchCommandPalette(
      detail.linkedThreads
        ? CommandPaletteUiAction.OpenSearch({
            query: detail.query,
            linkedThreads: detail.linkedThreads,
          })
        : CommandPaletteUiAction.OpenSearch({ query: detail.query }),
    );
  } else {
    dispatchCommandPalette(CommandPaletteUiAction.SetOpen({ open: true }));
  }
}

/** True while the palette popup is on screen, including its closing animation. */
export function isCommandPaletteOpen(): boolean {
  return (
    typeof document !== "undefined" && document.querySelector("[data-command-palette]") !== null
  );
}
