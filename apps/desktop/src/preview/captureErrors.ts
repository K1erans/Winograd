import { PreviewCaptureFailure } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Match from "effect/Match";
import type { PreviewManagerError } from "./Manager.ts";

/** Classify before Electron replaces a rejected IPC Error with its message. */
export function normalizeCaptureFailure(
  error: PreviewManagerError,
  stage: PreviewCaptureFailure["stage"],
): PreviewCaptureFailure {
  return Match.value(error).pipe(
    Match.tag(
      "PreviewTabNotFoundError",
      "PreviewWebContentsNotFoundError",
      "PreviewMainWindowClosedError",
      () => new PreviewCaptureFailure({ reason: "renderer-unavailable", stage }),
    ),
    Match.tag(
      "PreviewWebviewNotInitializedError",
      "PreviewRecordingCaptureUnavailableError",
      () => new PreviewCaptureFailure({ reason: "capture-unavailable", stage }),
    ),
    Match.tag(
      "PreviewRecordingArmConflictError",
      () => new PreviewCaptureFailure({ reason: "recording-conflict", stage }),
    ),
    Match.tag("PreviewOperationError", (opError) => {
      let reason: PreviewCaptureFailure["reason"] = "capture-failed";
      let resolvedStage = stage;

      if (opError.operation === "captureScreenshot.capturePage") {
        resolvedStage = "capture-page";

        if (
          opError.cause instanceof Error &&
          opError.cause.message === "Current display surface not available for capture"
        ) {
          reason = "capture-unavailable";
        }
      }

      if (Cause.isTimeoutError(opError.cause)) reason = "capture-timeout";

      return new PreviewCaptureFailure({ reason, stage: resolvedStage });
    }),
    Match.orElse(() => new PreviewCaptureFailure({ reason: "capture-failed", stage })),
  );
}
