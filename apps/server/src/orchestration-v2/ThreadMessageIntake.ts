import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { appendUserInputAttachmentPaths } from "../provider/userInputAttachments.ts";
import {
  AddonTurnBlockedError,
  AuthProvidersManageScope,
  type ChatAttachment,
  type CommandId,
  type OrchestrationV2Command,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AddonBridge, type AddonThread, type AddonTurn } from "../addons/AddonBridge.ts";
import { AddonHost } from "../addons/AddonHost.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "./Orchestrator.ts";

import * as AttachmentClaims from "./AttachmentClaims.ts";
import { isProviderSignOutPrompt } from "./CommandPolicy.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { Predicate } from "effect";

// These failures precede commitCommand; generic dispatch errors can follow commits and remain ambiguous.
function dispatchWasNotAccepted(
  error: Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
) {
  return Match.value(error).pipe(
    Match.tag(
      "OrchestratorCommandRejectedError",
      "OrchestratorThreadAlreadyExistsError",
      "OrchestratorProjectionError",
      "OrchestratorProviderAdapterError",
      "OrchestratorCommandPreviouslyRejectedError",
      "OrchestratorCommandIdConflictError",
      "OrchestratorSubagentThreadReadOnlyError",
      "OrchestratorThreadMovedError",
      "OrchestratorThreadAboveModeLimitError",
      "OrchestratorProviderSelectionBusyError",
      "OrchestratorRuntimeModeAboveCeilingError",
      "ThreadManagementProviderInstanceDisabledError",
      "ThreadManagementWorktreeRestoreError",
      () => true,
    ),
    Match.orElse(() => false),
  );
}

const isOrchestratorError = Schema.is(Orchestrator.OrchestratorV2Error);
const isThreadManagementError = Schema.is(ThreadManagement.ThreadManagementError);

const releaseUnusedClaims = Effect.fn("ThreadMessageIntake.releaseUnusedClaims")(function* (
  claimedPaths: ReadonlyArray<string>,
  accepted: ReadonlyArray<ChatAttachment>,
) {
  if (claimedPaths.length === 0) return;
  const config = yield* ServerConfig.ServerConfig;

  const retained = new Set(
    accepted.flatMap((attachment) => {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });

      return path ? [path, `${path}.txt`] : [];
    }),
  );

  yield* AttachmentClaims.releaseClaimedAttachments(
    claimedPaths.filter((path) => !retained.has(path)),
  );
});

/**
 * A guest message goes out with the files the guest attached, never ones a client names. They
 * are already the thread's attachments. A message no longer waiting gets none; the orchestrator
 * then refuses or replays the send.
 */
const withGuestAttachments = Effect.fn("ThreadMessageIntake.withGuestAttachments")(function* (
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
) {
  if (command.guestMessageId === undefined) return command;
  const threads = yield* ThreadManagement.ThreadManagementService;

  // Only the thread record is needed; the window keeps the read small.
  const { projection } = yield* threads
    .getThreadSnapshotWindow(command.threadId, { rowLimit: 1 })
    .pipe(
      Effect.mapError(
        (cause) =>
          new AttachmentClaims.AttachmentClaimError({
            message: "Failed to read the guest message.",
            cause,
          }),
      ),
    );

  const message = projection.thread.guestShare?.messages.find(
    (candidate) => candidate.id === command.guestMessageId && candidate.status === "pending",
  );

  return { ...command, attachments: message?.attachments ?? [] };
});

/**
 * For a caller without `providers:manage`. An edit that omits `attachments` keeps the queued
 * ones, so `/logout` signs out only when the queued message has none. The edit goes on with
 * the files read here, so an edit racing this one cannot strip them afterwards.
 */
export const withQueuedAttachmentsOnSignOutText = Effect.fn(
  "ThreadMessageIntake.withQueuedAttachmentsOnSignOutText",
)(function* (command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>) {
  if (
    command.attachments !== undefined ||
    !isProviderSignOutPrompt({ text: command.text, attachments: [] })
  ) {
    return command;
  }

  const threads = yield* ThreadManagement.ThreadManagementService;

  // A retry of an accepted edit replays its receipt, even after its run left the queue.
  if (yield* threads.hasReceipt(command.commandId)) return command;

  const { runs } = yield* threads.getThreadRecords(command.threadId, ["runs"], {
    runIds: [command.runId],
  });

  const queuedRun = runs.find((run) => run.id === command.runId && run.status === "queued");

  const attachments =
    queuedRun === undefined
      ? []
      : ((yield* threads.getMessagesById(command.threadId, [queuedRun.userMessageId])).get(
          queuedRun.userMessageId,
        )?.attachments ?? []);

  if (attachments.length === 0) return yield* rpcAuthorizationError(AuthProvidersManageScope);

  return { ...command, attachments };
});

/**
 * Add-on `beforeTurnSend` hooks see each message a person or agent sends, and may rewrite or
 * refuse it. A retry of an accepted command skips them: its message is already sent. With no
 * add-on that has the hook, this is one read of the host's current snapshot.
 * Returns the turn as the hooks left it, or undefined when none ran.
 */
export const addonTurn = Effect.fn("ThreadMessageIntake.addonTurn")(function* <E, R>(
  commandId: CommandId,
  prompt: string,
  thread: (bridge: AddonBridge["Service"]) => Effect.Effect<AddonThread | undefined, E, R>,
) {
  const host = yield* Effect.serviceOption(AddonHost);
  const bridge = yield* Effect.serviceOption(AddonBridge);

  if (Option.isNone(host) || Option.isNone(bridge)) return undefined;

  const hooked = Option.exists(yield* Stream.runHead(host.value.snapshot), (snapshot) =>
    snapshot.addons.some((addon) => addon.contributes.hooks.includes("beforeTurnSend")),
  );

  if (!hooked) return undefined;
  const threads = yield* ThreadManagement.ThreadManagementService;

  if (yield* threads.hasReceipt(commandId)) return undefined;
  const target = yield* thread(bridge.value);

  if (target === undefined) return undefined;
  const decision = yield* host.value.beforeTurnSend({ thread: target, prompt });

  if (decision.action === "allow") {
    // A rewrite to blank text would send nothing, so the original goes instead.
    const sent = decision.prompt.trim() === "" ? prompt : decision.prompt;

    return { thread: target, prompt: sent } satisfies AddonTurn;
  }

  const [blocker] = decision.notices;

  return yield* new AddonTurnBlockedError(
    blocker.reason === undefined
      ? { addonId: blocker.addonId, addonName: blocker.addonName }
      : { addonId: blocker.addonId, addonName: blocker.addonName, reason: blocker.reason },
  );
});

/** A new thread has no record yet, so its hooks see the thread about to be created. */
export const newAddonThread = Effect.fn("ThreadMessageIntake.newAddonThread")(function* (
  bridge: AddonBridge["Service"],
  thread: Pick<AddonThread, "id" | "title" | "projectId" | "branch" | "worktreePath">,
) {
  const now = DateTime.formatIso(yield* DateTime.now);

  return {
    ...thread,
    projectName: (yield* bridge.getProject(thread.projectId))?.name ?? null,
    status: "idle",
    settled: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: null,
    turnCount: 0,
  } satisfies AddonThread;
});

const withAddonPrompt = Effect.fn("ThreadMessageIntake.withAddonPrompt")(function* (
  command: OrchestrationV2Command,
) {
  // A guest message is sent with the guest's own text, not `text`.
  if (
    command.type !== "queued-run.edit" &&
    (command.type !== "message.dispatch" || command.guestMessageId !== undefined)
  ) {
    return command;
  }

  const turn = yield* addonTurn(command.commandId, command.text, (bridge) =>
    bridge.getThread(command.threadId),
  );

  return turn === undefined || turn.prompt === command.text
    ? command
    : { ...command, text: turn.prompt };
});

/**
 * `sender.managesProviders` is whether the caller holds `providers:manage`. RPC authorization
 * has already checked every command whose payload shows a provider sign-out; a queued edit
 * that keeps its attachments is the one case decided here.
 */
export const dispatchCommand = Effect.fn("ThreadMessageIntake.dispatchCommand")(function* (
  incoming: OrchestrationV2Command,
  sender: { readonly managesProviders: boolean },
) {
  // Add-on hooks first, so the checks below see the text that is sent.
  const sent = yield* withAddonPrompt(incoming);

  const command =
    sent.type === "message.dispatch"
      ? yield* withGuestAttachments(sent)
      : sent.type === "queued-run.edit" && !sender.managesProviders
        ? yield* withQueuedAttachmentsOnSignOutText(sent)
        : sent;

  const threads = yield* ThreadManagement.ThreadManagementService;

  if (command.type === "runtime-request.respond" && command.attachmentsByQuestionId) {
    const config = yield* ServerConfig.ServerConfig;
    const incomingByQuestionId = command.attachmentsByQuestionId;
    yield* AttachmentClaims.validateAttachmentLimits(Object.values(incomingByQuestionId).flat());
    const claimedPaths: string[] = [];

    const prepared = yield* Effect.gen(function* () {
      const attachmentsByQuestionId: import("@t3tools/contracts").UserInputAttachments = {};

      for (const [questionId, attachments] of Object.entries(incomingByQuestionId)) {
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId: command.threadId,
          attachments,
        });

        claimedPaths.push(...claimed.claimedPaths);
        Object.defineProperty(attachmentsByQuestionId, questionId, {
          value: claimed.attachments,
          enumerable: true,
        });
      }

      // An answer by message carries its files as message attachments, not paths in its text.
      const { runtimeRequests } = yield* threads
        .getThreadRecords(command.threadId, ["runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AttachmentClaims.AttachmentClaimError({
                message: "Failed to read the question.",
                cause,
              }),
          ),
        );

      const answersByMessage =
        runtimeRequests.find((request) => request.id === command.requestId)?.responseCapability
          .type === "message";

      const answers = answersByMessage
        ? (command.answers ?? {})
        : yield* appendUserInputAttachmentPaths({
            answers: command.answers ?? {},
            attachmentsByQuestionId,
            attachmentsDir: config.attachmentsDir,
          }).pipe(
            Effect.mapError(
              (cause) => new AttachmentClaims.AttachmentClaimError({ message: cause.issue }),
            ),
          );

      return { answers, attachmentsByQuestionId };
    }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimedPaths)));

    return yield* threads
      .dispatch({
        ...command,
        answers: prepared.answers,
        attachmentsByQuestionId: prepared.attachmentsByQuestionId,
      })
      .pipe(
        Effect.tap((result) => {
          // Replayed receipts refer to the first answer; release this attempt's unused copies only with a resolved item.
          // Missing questionAnswer means no accepted attachments; missing resolution leaves delivery ambiguous.
          const answeredItems = result.storedEvents.flatMap(({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_input_request" &&
            event.payload.requestId === command.requestId
              ? [event.payload]
              : [],
          );

          return answeredItems.length > 0
            ? releaseUnusedClaims(
                claimedPaths,
                answeredItems.flatMap((item) =>
                  item.questionAnswer === undefined
                    ? []
                    : Object.values(item.questionAnswer.attachmentsByQuestionId).flat(),
                ),
              )
            : Effect.void;
        }),
        Effect.tapError((error) =>
          dispatchWasNotAccepted(error)
            ? AttachmentClaims.releaseClaimedAttachments(claimedPaths)
            : Effect.void,
        ),
      );
  }

  if (
    command.type !== "message.dispatch" &&
    (command.type !== "queued-run.edit" || command.attachments === undefined)
  )
    return yield* threads.dispatch(command);

  // An accepted edit's retry replays its receipt even if a later cleanup removed its files.
  if (command.type === "queued-run.edit" && !(yield* threads.hasReceipt(command.commandId))) {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;

    // A stale view can keep a file that another client's edit dropped and deleted.
    for (const attachment of command.attachments ?? []) {
      if (AttachmentClaims.attachmentIsPendingUpload(attachment)) continue;
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });

      if (
        path !== null &&
        !(yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)))
      ) {
        return yield* new AttachmentClaims.AttachmentClaimError({
          message: `Attachment '${attachment.name}' cannot be sent: attachment not found.`,
        });
      }
    }
  }

  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: command.threadId,
    attachments: command.attachments ?? [],
  });

  return yield* threads
    .dispatch(
      command.context
        ? {
            ...command,
            attachments: claimed.attachments,
            context: remapComposerContextAttachments(
              command.context,
              command.attachments ?? [],
              claimed.attachments,
            ),
          }
        : { ...command, attachments: claimed.attachments },
    )
    .pipe(
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.storedEvents.flatMap(({ event }) =>
            event.type === "message.updated" ? event.payload.attachments : [],
          ),
        ),
      ),
      Effect.tapError((error) =>
        dispatchWasNotAccepted(error)
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void,
      ),
    );
});

export const sendToThread = Effect.fn("ThreadMessageIntake.sendToThread")(function* (
  input: ThreadManagement.ThreadManagementSendInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;

  const turn = yield* addonTurn(input.commandId, input.text, (bridge) =>
    bridge.getThread(input.threadId),
  );

  const text = turn?.prompt ?? input.text;
  const claimed = yield* AttachmentClaims.claimPendingAttachments(input);

  return yield* threads.sendToThread({ ...input, text, attachments: claimed.attachments }).pipe(
    Effect.tap((result) => releaseUnusedClaims(claimed.claimedPaths, result.message.attachments)),
    Effect.tapError((error) =>
      dispatchWasNotAccepted(error)
        ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
        : Effect.void,
    ),
  );
});

/**
 * A launch's hooks see the thread it is about to create, under the id it will have, so a
 * launch without one gets its id here.
 */
const withLaunchAddonPrompt = Effect.fn("ThreadMessageIntake.withLaunchAddonPrompt")(function* (
  input: ThreadLaunch.ThreadLaunchInput,
) {
  const message = input.initialMessage;

  if (message === undefined) return input;
  const launches = yield* ThreadLaunch.ThreadLaunchService;

  const turn = yield* addonTurn(input.commandId, message.text, (bridge) =>
    Effect.gen(function* () {
      const existing =
        input.threadId === undefined ? undefined : yield* bridge.getThread(input.threadId);

      if (existing !== undefined) return existing;
      const strategy = input.workspaceStrategy;

      const id = input.threadId ?? (yield* launches.allocateThreadId(input));

      return yield* newAddonThread(bridge, {
        id,
        title: input.title,
        projectId: input.projectId,
        branch: strategy.branch ?? null,
        worktreePath: strategy.type === "existing_worktree" ? strategy.worktreePath : null,
      });
    }),
  );

  if (turn === undefined) return input;

  return {
    ...input,
    threadId: ThreadId.make(turn.thread.id),
    initialMessage: { ...message, text: turn.prompt },
  };
});

export const launchThread = Effect.fn("ThreadMessageIntake.launchThread")(function* (
  launchInput: ThreadLaunch.ThreadLaunchInput,
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  yield* AttachmentClaims.validateAttachmentLimits(launchInput.initialMessage?.attachments ?? []);
  const input = yield* withLaunchAddonPrompt(launchInput);

  if (!input.initialMessage?.attachments.some(AttachmentClaims.attachmentIsPendingUpload)) {
    return yield* launches.launch(input);
  }

  if (input.threadId === undefined) {
    return yield* new AttachmentClaims.AttachmentClaimError({
      message: "Uploaded attachments need a thread id at launch.",
    });
  }

  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: input.threadId,
    attachments: input.initialMessage.attachments,
  });

  return yield* launches
    .launch({
      ...input,
      initialMessage: input.initialMessage.context
        ? {
            ...input.initialMessage,
            attachments: claimed.attachments,
            context: remapComposerContextAttachments(
              input.initialMessage.context,
              input.initialMessage.attachments,
              claimed.attachments,
            ),
          }
        : { ...input.initialMessage, attachments: claimed.attachments },
    })
    .pipe(
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.projection.messages.flatMap((message) => message.attachments),
        ),
      ),
      Effect.tapError((error) => {
        if (Predicate.isTagged(error, "ThreadManagementProviderInstanceDisabledError")) {
          return AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths);
        }

        // Project/receipt reads precede dispatch; create-thread errors can wrap post-message reads and prove nothing alone.
        const notAccepted =
          error.operation === "resolve-project" ||
          error.operation === "read-receipt" ||
          ((error.operation === "create-thread" || error.operation === "dispatch-message") &&
            (isOrchestratorError(error.cause) || isThreadManagementError(error.cause)) &&
            // Projection errors under create-thread can occur after the message commit.
            (error.operation !== "create-thread" ||
              !Predicate.isTagged(error.cause, "OrchestratorProjectionError")) &&
            dispatchWasNotAccepted(error.cause));

        return notAccepted
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void;
      }),
    );
});
