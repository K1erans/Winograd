import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Predicate } from "effect";
import { AsyncResult } from "effect/reactivity";

import type { OpenPreviewMutation } from "./browser/openFileInPreview";
import type { ClosedView, ClosedViewEntry } from "./closedViewStore";
import {
  openPreviewSession,
  type OpenPreviewSessionInput,
} from "./components/preview/openPreviewSession";
import {
  rightPanelHostRef,
  type RightPanelSurface,
  selectThreadRightPanelState,
  type ThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

export interface ReopenOwnerState {
  environmentKnown: boolean;
  catalogReady: boolean;
  ownerExists: boolean;
  /** False only for a side chat tab whose thread is gone, or a workflow run gone from its list. */
  sideChatExists: boolean;
  shellLive: boolean;
  panel: ThreadRightPanelState;
}

export interface ReopenPlan {
  drop: ClosedViewEntry[];
  restore: ClosedViewEntry | null;
}

export function planNextReopen(
  entries: readonly ClosedViewEntry[],
  ownerState: (entry: ClosedViewEntry) => ReopenOwnerState,
): ReopenPlan {
  const drop: ClosedViewEntry[] = [];

  for (const entry of entries) {
    const owner = ownerState(entry);

    if (!owner.environmentKnown) {
      if (!owner.catalogReady) break;
      drop.push(entry);
      continue;
    }

    if (!owner.ownerExists || !owner.sideChatExists) {
      if (owner.shellLive) continue;
      break;
    }

    const alreadyOpen =
      entry.kind === "panel-tab"
        ? owner.panel.isOpen && owner.panel.surfaces.some((s) => s.id === entry.surface.id)
        : owner.panel.surfaces.some(
            (s) => s.kind === "preview" && s.resourceId === entry.snapshot.tabId,
          );

    if (alreadyOpen) {
      drop.push(entry);
      continue;
    }

    return { drop, restore: entry };
  }

  return { drop, restore: null };
}

export function pullRequestsSearchForRestore<S extends object>(
  preferences: S,
  selected: RightPanelSurface | null,
) {
  if (selected?.kind !== "pull-request") return preferences;

  const search: S & {
    repository: string;
    number: number;
    selectedProjectId: ProjectId;
    selectedHost?: string;
    selectedEnvironmentId?: EnvironmentId;
  } = {
    ...preferences,
    repository: selected.repository,
    number: selected.number,
    // SAFETY: restored pull-request surfaces were persisted from a live ProjectId.
    selectedProjectId: selected.projectId as ProjectId,
  };

  if (selected.host !== undefined) search.selectedHost = selected.host;

  if (selected.environmentId !== undefined) {
    // SAFETY: restored pull-request surfaces were persisted from a live EnvironmentId.
    search.selectedEnvironmentId = selected.environmentId as EnvironmentId;
  }

  return search;
}

export function issuesSearchForRestore<S extends object>(
  preferences: S,
  selected: RightPanelSurface | null,
) {
  if (selected?.kind !== "issue") return preferences;

  const search: S & {
    selectedProjectId: ProjectId;
    tracker: string;
    scope: string;
    key: string;
    selectedHost?: string;
    selectedEnvironmentId?: EnvironmentId;
  } = {
    ...preferences,
    // SAFETY: restored issue surfaces were persisted from a live ProjectId.
    selectedProjectId: selected.projectId as ProjectId,
    tracker: selected.tracker,
    scope: selected.scope,
    key: selected.key,
  };

  if (selected.environmentId !== undefined) {
    // SAFETY: restored issue surfaces were persisted from a live EnvironmentId.
    search.selectedEnvironmentId = selected.environmentId as EnvironmentId;
  }

  if (selected.host !== undefined) search.selectedHost = selected.host;

  return search;
}

export async function reopenClosedView(
  view: ClosedView,
  options: {
    openPreview: OpenPreviewMutation;
    workspaceAvailable: boolean;
  },
): Promise<boolean> {
  const panels = useRightPanelStore.getState();
  const ref = view.threadRef;

  if (view.kind === "browser") {
    const navStatus = view.snapshot.navStatus;

    const sessionInput: OpenPreviewSessionInput<unknown> = {
      openPreview: options.openPreview,
      threadRef: ref,
    };

    if ("url" in navStatus) sessionInput.url = navStatus.url;

    if (view.snapshot.viewport !== undefined) sessionInput.viewport = view.snapshot.viewport;

    if (view.snapshot.profileId !== undefined) sessionInput.profileId = view.snapshot.profileId;

    if (view.snapshot.zoomFactor !== undefined) sessionInput.zoomFactor = view.snapshot.zoomFactor;

    if (view.snapshot.colorScheme !== undefined) {
      sessionInput.colorScheme = view.snapshot.colorScheme;
    }

    const result = await openPreviewSession(sessionInput);

    if (AsyncResult.isFailure(result)) return false;
    panels.openBrowser(ref, result.value.tabId);

    return true;
  }

  const surface = view.surface;

  if (
    !options.workspaceAvailable &&
    (surface.kind === "files" || (surface.kind === "file" && !surface.attachment))
  )
    return false;

  switch (surface.kind) {
    case "preview":
      if (surface.resourceId !== null) return false;
      panels.openBrowser(ref, null);
      break;
    case "file":
      if (surface.attachment) panels.openAttachment(ref, surface.attachment);
      else {
        panels.openFile(ref, surface.relativePath, surface.revealLine ?? undefined);

        if (Predicate.isString(surface.folderTrail)) {
          panels.navigateFolder(ref, surface.id, surface.relativePath, surface.folderTrail);
        }
      }

      break;
    case "files": {
      const rootAlreadyExists = selectThreadRightPanelState(
        panels.byThreadKey,
        rightPanelHostRef(ref),
      ).surfaces.some((current) => current.kind === "files");

      panels.open(ref, "files");

      if (!rootAlreadyExists && Predicate.isString(surface.folderTrail)) {
        panels.navigateFolder(ref, surface.id, "", surface.folderTrail);
      }

      break;
    }

    case "device":
      if (surface.target) {
        panels.openDevice(ref, surface.target);

        if (surface.title) panels.renameDevice(ref, surface.id, surface.title);
      } else panels.open(ref, "device");
      break;
    case "pull-request":
      panels.openPullRequest(ref, surface);
      break;
    case "issue":
      panels.openIssue(ref, surface);
      break;
    case "thread":
      panels.openThread(ref, surface.threadId);
      break;
    case "linked-thread":
      panels.openLinkedThread(ref, surface);
      break;
    case "workflow-run":
      return false;
    case "addon-view":
      panels.openAddonView(ref, surface);
      break;
    default:
      panels.open(ref, surface.kind);
  }

  return true;
}
