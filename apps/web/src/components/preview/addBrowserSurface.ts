import {
  mapAtomCommandResult,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { PreviewSessionSnapshot, ScopedThreadRef } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import type { BrowserSettingsReadError, OpenPreviewMutation } from "~/browser/openFileInPreview";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

import { openPreviewSession, type OpenPreviewSessionInput } from "./openPreviewSession";

export async function addBrowserSurface<E>(input: {
  readonly threadRef: ScopedThreadRef;
  readonly openPreview: OpenPreviewMutation<E>;
  readonly profileId?: string | undefined;
  readonly duplicateFrom?: PreviewSessionSnapshot;
}): Promise<AtomCommandResult<void, E | BrowserSettingsReadError>> {
  const source = input.duplicateFrom;

  const openInput: OpenPreviewSessionInput<E> = {
    openPreview: input.openPreview,
    threadRef: input.threadRef,
  };

  if (input.profileId !== undefined) openInput.profileId = input.profileId;

  if (source !== undefined) {
    if (Predicate.hasProperty(source.navStatus, "url")) openInput.url = source.navStatus.url;

    if (source.profileId !== undefined) openInput.profileId = source.profileId;

    if (source.viewport !== undefined) openInput.viewport = source.viewport;

    if (source.zoomFactor !== undefined) openInput.zoomFactor = source.zoomFactor;

    if (source.colorScheme !== undefined) openInput.colorScheme = source.colorScheme;
    openInput.runtime = source.runtime ?? "desktop";
  }

  const result = await openPreviewSession(openInput);

  return mapAtomCommandResult(result, (snapshot) => {
    useRightPanelStore.getState().openBrowser(input.threadRef, snapshot.tabId);

    if (source) {
      const panels = useRightPanelStore.getState();
      const { surfaces } = selectThreadRightPanelState(panels.byThreadKey, input.threadRef);

      const sourceIndex = surfaces.findIndex(
        (surface) => surface.kind === "preview" && surface.resourceId === source.tabId,
      );

      const duplicate = surfaces.find(
        (surface) => surface.kind === "preview" && surface.resourceId === snapshot.tabId,
      );

      if (sourceIndex >= 0 && duplicate) {
        panels.moveSurface(input.threadRef, duplicate.id, sourceIndex + 1);
      }
    }
  });
}
