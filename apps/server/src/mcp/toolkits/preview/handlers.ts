import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PREVIEW_RECORDING_STOP_TIMEOUT_MS,
  PreviewAutomationRecordingTransferError,
  PreviewAutomationRecordingDesktopUpdateRequiredError,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationActInputs,
  OrchestratorMcpFailure,
  type ToolActivityIcon,
  type ThreadId,
  type PreviewAutomationOperation,
  type PreviewAutomationOpenInput,
  type PreviewAutomationRecordingStatus,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationSnapshotMetadata,
  type PreviewAutomationStatus,
  type PreviewTabId,
} from "@t3tools/contracts";

import {
  parseAttachmentUuid,
  parseAttachmentFileExtension,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  toSafeThreadAttachmentSegment,
} from "../../../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../../../attachmentPaths.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit, PreviewToolkit } from "./tools.ts";

/** Whether a preview the agent
 * said nothing about surfaces is the user's `browserAutoShowFloatingPreview`
 * preference, which is desktop-local and unreadable from here — filling in
 * `true` would silently override it for every `preview_open`.
 */
function normalizePreviewOpenInput(input: PreviewAutomationOpenInput): PreviewAutomationOpenInput {
  const open = input.open ?? input.show;

  return open === undefined
    ? { ...input, reuseExistingTab: input.reuseExistingTab ?? true }
    : { ...input, open, show: open, reuseExistingTab: input.reuseExistingTab ?? true };
}

const invoke = Effect.fn("PreviewToolkit.invoke")(function* <A>(
  operation: PreviewAutomationOperation,
  input: PreviewAutomationBroker.PreviewAutomationInvokeInput["input"],
  timeoutMs?: number,
  tabId?: PreviewTabId,
): Effect.fn.Return<
  { result: A; toolIcon?: ToolActivityIcon },
  import("@t3tools/contracts").PreviewAutomationError,
  McpInvocationContext.McpInvocationContext | PreviewAutomationBroker.PreviewAutomationBroker
> {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  let targetTabId = tabId;

  const request = {
    onTargetTab: (resolvedTabId: PreviewTabId | undefined) => {
      targetTabId = resolvedTabId;
    },
    scope,
    operation,
    input,
  };

  const timedRequest = timeoutMs === undefined ? request : { ...request, timeoutMs };

  const result = yield* broker.invoke<A>(
    tabId === undefined ? timedRequest : { ...timedRequest, tabId },
  );

  if (["status", "open", "navigate", "snapshot"].includes(operation)) return { result };

  const statusTabId =
    (operation !== "evaluate" && Predicate.isObjectOrArray(result)
      ? // SAFETY: every non-evaluate preview operation resolves to a contract result whose optional `tabId` is a PreviewTabId.
        (result as { tabId?: PreviewTabId }).tabId
      : undefined) ?? targetTabId;

  const page = yield* broker
    .invoke<PreviewAutomationStatus>(
      statusTabId === undefined
        ? { scope, operation: "status", input: {}, timeoutMs: 500, updateCurrentTab: false }
        : {
            scope,
            operation: "status",
            input: {},
            timeoutMs: 500,
            updateCurrentTab: false,
            tabId: statusTabId,
          },
    )
    .pipe(Effect.orElseSucceed(() => null));

  const pageUrl = page?.url;

  if (pageUrl && /^https?:\/\//i.test(pageUrl) && pageUrl.length <= 4096) {
    return { result, toolIcon: { _tag: "website" as const, pageUrl } };
  }

  return { result };
});

const invokeTargeted = <A extends object>(
  operation: PreviewAutomationOperation,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly [key: string]: PreviewAutomationBroker.PreviewAutomationInvokeInput["input"];
  },
  timeoutMs?: number,
) => {
  const { tabId, ...operationInput } = input;

  return invoke<A>(operation, operationInput, timeoutMs, tabId).pipe(
    Effect.map(({ result, toolIcon }) => (toolIcon ? { ...result, toolIcon } : { ...result })),
  );
};

const decodeActInput = Record.map(PreviewAutomationActInputs, (schema) =>
  Schema.decodeUnknownEffect(schema),
);

const UploadedRecordingArtifact = Schema.Struct({
  ...PreviewAutomationRecordingArtifact.fields,
  uploadedAttachmentId: Schema.optional(Schema.String),
});

const decodeUploadedRecordingArtifact = Schema.decodeUnknownEffect(UploadedRecordingArtifact);

export const claimPreviewRecording = Effect.fn("PreviewToolkit.claimRecording")(function* (
  threadId: ThreadId,
  response: typeof UploadedRecordingArtifact.Encoded,
) {
  const artifact = yield* decodeUploadedRecordingArtifact(response).pipe(
    Effect.mapError(
      (cause) =>
        new PreviewAutomationRecordingTransferError({
          threadId,
          cause,
        }),
    ),
  );

  if (!artifact.uploadedAttachmentId) {
    return yield* new PreviewAutomationRecordingDesktopUpdateRequiredError({ threadId });
  }

  const config = yield* ServerConfig.ServerConfig;
  const uuid = parseAttachmentUuid(artifact.uploadedAttachmentId);
  const extension = parseAttachmentFileExtension(artifact.uploadedAttachmentId);
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  const pendingId = `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${uuid}-${extension}`;

  if (!uuid || !extension || !threadSegment || artifact.uploadedAttachmentId !== pendingId) {
    return yield* new PreviewAutomationRecordingTransferError({
      threadId,
    });
  }

  const finalId = `${threadSegment}-${uuid}-${extension}`;

  const currentPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${pendingId}.${extension}`,
  });

  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${finalId}.${extension}`,
  });

  if (!currentPath || !finalPath) {
    return yield* new PreviewAutomationRecordingTransferError({ threadId });
  }

  const fileSystem = yield* FileSystem.FileSystem;

  const validateFile = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.filterOrFail(
        (stat) =>
          stat.type === "File" &&
          Number(stat.size) === artifact.sizeBytes &&
          artifact.sizeBytes > 0 &&
          artifact.sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        () => new PreviewAutomationRecordingTransferError({ threadId }),
      ),
    );

  yield* Effect.gen(function* () {
    yield* validateFile(currentPath);
    yield* fileSystem.rename(currentPath, finalPath);
  }).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => validateFile(finalPath)),
    Effect.mapError((cause) => new PreviewAutomationRecordingTransferError({ threadId, cause })),
  );
  const { uploadedAttachmentId: _uploadedAttachmentId, ...recording } = artifact;

  return { ...recording, id: finalId, path: finalPath };
});

const handlers = {
  preview_dialog: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("dialog", input),
  ),
  preview_status: McpToolAccess.readsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("status", input ?? {}),
  ),
  // Models often pass a dev server as both `url` and `target`; the target knows the environment.
  preview_open: McpToolAccess.actsAsCaller(({ target, url, ...input }) =>
    Effect.gen(function* () {
      const opened = yield* invokeTargeted<PreviewAutomationStatus>(
        "open",
        normalizePreviewOpenInput(
          target === undefined && url !== undefined ? { ...input, url } : input,
        ),
      );

      if (target === undefined || opened.tabId === null) return opened;

      return yield* invokeTargeted<PreviewAutomationStatus>("navigate", {
        target,
        tabId: opened.tabId,
      });
    }),
  ),
  preview_navigate: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationStatus>("navigate", input, input.timeoutMs),
  ),
  preview_resize: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationResizeResult>("resize", input, input.timeoutMs),
  ),
  preview_set_appearance: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationSetColorSchemeResult>("setColorScheme", input),
  ),
  preview_snapshot: McpToolAccess.readsAsCaller((input) => {
    const { includeImage, save, ...operationInput } = input ?? {};

    // The saved file is for people, so it keeps the resolution the agent's image is capped below.
    const snapshotInput =
      save === true ? { ...operationInput, fullScreenshot: true } : { ...operationInput };

    return invokeTargeted<PreviewAutomationSnapshot | PreviewAutomationSnapshotMetadata>(
      "snapshot",
      includeImage === true || save === true
        ? snapshotInput
        : { ...snapshotInput, pixelsRequired: false },
    );
  }),
  preview_act: McpToolAccess.actsAsCaller(({ action, ...input }) =>
    // The flat schema offers modifiers to every action; decoding would silently drop them.
    (input.modifiers !== undefined && !("modifiers" in PreviewAutomationActInputs[action].fields)
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${action} does not take modifiers; only press does.`,
          }),
        )
      : decodeActInput[action](input).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
          ),
        )
    ).pipe(
      Effect.flatMap((decoded) =>
        invokeTargeted<object>(
          action,
          decoded,
          "timeoutMs" in decoded ? decoded.timeoutMs : undefined,
        ),
      ),
    ),
  ),
  preview_evaluate: McpToolAccess.actsAsCaller(({ tabId, ...input }) =>
    invoke<unknown>("evaluate", input, undefined, tabId).pipe(
      Effect.map(({ result, toolIcon }) =>
        toolIcon ? { value: result ?? null, toolIcon } : { value: result ?? null },
      ),
    ),
  ),
  preview_wait_for: McpToolAccess.readsAsCaller((input) =>
    invokeTargeted<object>("waitFor", input, input.timeoutMs),
  ),
  preview_recording_start: McpToolAccess.actsAsCaller((input) =>
    invokeTargeted<PreviewAutomationRecordingStatus>("recordingStart", input ?? {}).pipe(
      Effect.map((status) => ({ ...status, maxSizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES })),
    ),
  ),
  preview_recording_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const { tabId, ...operationInput } = input;

      const response = yield* invoke<typeof UploadedRecordingArtifact.Encoded>(
        "recordingStop",
        { ...operationInput, transferToEnvironment: true },
        PREVIEW_RECORDING_STOP_TIMEOUT_MS,
        tabId,
      );

      const artifact = yield* claimPreviewRecording(scope.thread.threadId, response.result);

      return response.toolIcon ? { ...artifact, toolIcon: response.toolIcon } : { ...artifact };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof PreviewToolkit.tools>;

const { preview_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(PreviewStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(PreviewSnapshotToolkit, {
  preview_snapshot,
});
