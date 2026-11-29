import type {
  EnvironmentId,
  PreviewAppearancePreference,
  PreviewOpenInput,
  PreviewRuntime,
  PreviewSessionSnapshot,
  PreviewViewportSetting,
  PreviewZoomFactor,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import { AsyncResult } from "effect/reactivity";

import { resolveBrowserDefaults } from "~/browser/browserDefaults";
import { BrowserSettingsReadError, isBrowserSettingsReadError } from "~/browser/openFileInPreview";
import { previewRuntimeFor } from "~/browser/previewRuntime";
import { applyPreviewServerSnapshot, rememberPreviewUrl } from "~/previewStateStore";

export interface OpenPreviewSessionInput<E> {
  openPreview: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: PreviewOpenInput;
  }) => Promise<AtomCommandResult<PreviewSessionSnapshot, E>>;
  threadRef: ScopedThreadRef;
  url?: string;
  viewport?: PreviewViewportSetting;
  profileId?: string;
  zoomFactor?: PreviewZoomFactor;
  colorScheme?: PreviewAppearancePreference;
  runtime?: PreviewRuntime;
}

export async function openPreviewSession<E>(
  input: OpenPreviewSessionInput<E>,
): Promise<AtomCommandResult<PreviewSessionSnapshot, E | BrowserSettingsReadError>> {
  // Wait for settings hydration so new tabs cannot retain uncorrected schema defaults.
  const defaults = await resolveBrowserDefaults().catch(
    (cause: unknown) => new BrowserSettingsReadError({ cause }),
  );

  if (isBrowserSettingsReadError(defaults)) {
    return AsyncResult.failure(Cause.fail(defaults));
  }

  const runtime = input.runtime ?? previewRuntimeFor(input.threadRef.environmentId);

  const baseInput = {
    threadId: input.threadRef.threadId,
    viewport: input.viewport ?? defaults.viewport,
    profileId: input.profileId ?? defaults.profileId,
  };

  const urlInput = input.url === undefined ? baseInput : { ...baseInput, url: input.url };

  const openInput: PreviewOpenInput =
    runtime === undefined || runtime === "desktop"
      ? urlInput
      : {
          ...urlInput,
          runtime,
          zoomFactor: input.zoomFactor ?? defaults.zoomFactor,
          colorScheme: input.colorScheme ?? defaults.appearance,
        };

  const result = await input.openPreview({
    environmentId: input.threadRef.environmentId,
    input: openInput,
  });

  if (Predicate.isTagged(result, "Failure")) {
    return result;
  }

  const snapshot = result.value;
  applyPreviewServerSnapshot(input.threadRef, snapshot);

  if (input.url !== undefined) {
    rememberPreviewUrl(
      input.threadRef,
      Predicate.hasProperty(snapshot.navStatus, "url") ? snapshot.navStatus.url : input.url,
    );
  }

  return result;
}
