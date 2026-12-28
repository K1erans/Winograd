import * as DocumentText from "../provider/DocumentText.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import type { DeepPartial } from "@t3tools/shared/Struct";
import { AddonBridge } from "../addons/AddonBridge.ts";
import { AddonHost } from "../addons/AddonHost.ts";
import * as AddonTestkit from "../addons/AddonHost.testkit.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);

    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

// SAFETY: fixtures fill only the fields the intake code under test reads.
const fixture = <T>(value: DeepPartial<T>) => value as T;

type ThreadRecords = Effect.Success<
  ReturnType<ThreadManagementService.ThreadManagementServiceApi["getThreadRecords"]>
>;

type ThreadSnapshotWindow = Effect.Success<
  ReturnType<ThreadManagementService.ThreadManagementServiceApi["getThreadSnapshotWindow"]>
>;

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceApi["getThreadRecords"] =
  () => Effect.succeed(fixture<ThreadRecords>({ runtimeRequests: [] }));

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-1"),
      threadId: ThreadId.make("thread-answer"),
      requestId: RuntimeRequestId.make("request-1"),
      answers: { q: ["Selected option"] },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");

    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();

    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });

    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];

    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-ambiguous"),
      threadId: ThreadId.make("thread-ambiguous"),
      requestId: RuntimeRequestId.make("request-ambiguous"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);

    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);

    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );

    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;

    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };

    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: OrchestrationV2ServerCommand[] = [];

    const layerGuestShare = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: layerFailingDispatchHandler(captured),
      // Only the share is read.
      getThreadSnapshotWindow: () =>
        Effect.succeed(
          fixture<ThreadSnapshotWindow>({
            projection: {
              thread: {
                guestShare: {
                  messages: [{ id: guestMessageId, status: "pending", attachments: [guestFile] }],
                },
              },
            },
          }),
        ),
    });

    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-message"),
      threadId: ThreadId.make("thread-guest"),
      messageId: MessageId.make("message-guest"),
      guestMessageId,
      text: "",
      attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(layerGuestShare), Effect.result);
    const command = captured[0];

    if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
    expect(command.attachments).toHaveLength(1);
    // The guest's file, which is already the thread's.
    expect(command.attachments).toEqual([guestFile]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-sign-out-edit");

    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };

    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];

    // The edit omits `attachments`, as an older client's does, so the queued ones stay.
    const edit = (run: string, managesProviders: boolean) =>
      dispatchCommand(
        {
          type: "queued-run.edit",
          commandId: CommandId.make(`edit-${run}-${managesProviders}`),
          threadId,
          runId: RunId.make(run),
          text: " /LOGOUT ",
        },
        { managesProviders },
      ).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) => Effect.succeed(commandId === "edit-replayed-false"),
            getThreadRecords: () =>
              Effect.succeed(
                fixture<ThreadRecords>({
                  runs: ["attached", "bare"].map((id) => ({
                    id: RunId.make(id),
                    status: "queued",
                    userMessageId: MessageId.make(id),
                  })),
                }),
              ),
            getMessagesById: (_threadId, [id]) =>
              Effect.succeed(
                // SAFETY: the edit path reads only each message's attachments.
                new Map([[id, { attachments: id === "attached" ? [image] : [] }]]) as never,
              ),
          }),
        ),
        Effect.flip,
      );

    expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
    expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
    expect(captured).toEqual([]);
    yield* edit("attached", false);
    yield* edit("bare", true);
    // A retry of an accepted edit reaches its receipt after its run left the queue.
    yield* edit("replayed", false);
    // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
    expect(captured).toMatchObject([
      { runId: "attached", attachments: [image] },
      { runId: "bare" },
      { runId: "replayed" },
    ]);
    expect(captured[1]).not.toHaveProperty("attachments");
    expect(captured[2]).not.toHaveProperty("attachments");
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("an add-on's beforeTurnSend refuses a message by name or sends its rewrite", () =>
  Effect.gen(function* () {
    const { host, bridge } = yield* AddonTestkit.setup({
      files: ["main-branch-guard"],
      threads: [
        AddonTestkit.thread({ id: "thread-main", branch: "main" }),
        AddonTestkit.thread({ id: "thread-feature", branch: "feature" }),
      ],
    });

    const installed = yield* host.install(`export default T3.addon({
      id: "shout",
      name: "Shout",
      triggers: {
        hooks: {
          beforeTurnSend: {
            run: (_ctx, turn) => ({
              action: "rewrite",
              prompt: turn.prompt === "blank" ? "  \\n " : turn.prompt.toUpperCase(),
            }),
          },
        },
      },
    });`);

    expect(installed).toMatchObject({ ok: true, state: { status: "active" } });

    const captured: OrchestrationV2ServerCommand[] = [];
    const accepted = new Set<string>();

    const send = (threadId: string, text = "hello", commandId = `send-${threadId}`) =>
      dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make(commandId),
        threadId: ThreadId.make(threadId),
        messageId: MessageId.make(`message-${threadId}`),
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              dispatch: layerFailingDispatchHandler(captured),
              getThreadRecords: noPendingRuntimeRequests,
              hasReceipt: (commandId) => Effect.succeed(accepted.has(commandId)),
            }),
            Layer.succeed(AddonHost, host),
            Layer.succeed(AddonBridge, bridge.service),
          ),
        ),
        Effect.flip,
      );

    const blocked = yield* send("thread-main");

    expect(blocked).toMatchObject({
      _tag: "AddonTurnBlockedError",
      addonId: "main-branch-guard",
      addonName: "Main Branch Guard",
      reason: "Use a worktree instead of sending turns on main.",
    });
    expect(blocked.message).toBe(
      'The add-on "Main Branch Guard" blocked this message: Use a worktree instead of sending turns on main.',
    );
    expect(captured).toEqual([]);

    // A retry of a message the server already accepted replays it, unchecked.
    accepted.add("send-thread-main-again");
    yield* send("thread-main", "hello", "send-thread-main-again");
    expect(captured).toMatchObject([{ threadId: "thread-main", text: "hello" }]);

    yield* send("thread-feature");
    yield* send("thread-feature", "blank", "send-blank");
    expect(captured.slice(1)).toMatchObject([
      { threadId: "thread-feature", text: "HELLO" },
      { threadId: "thread-feature", text: "blank" },
    ]);
  }).pipe(Effect.provide(Layer.merge(layerIntakeTest, AddonTestkit.services)), Effect.scoped),
);

it.effect("a launch's beforeTurnSend sees the id the new thread will have", () =>
  Effect.gen(function* () {
    const { host, bridge } = yield* AddonTestkit.setup();

    yield* host.install(`export default T3.addon({
      id: "tag",
      name: "Tag",
      triggers: {
        hooks: {
          beforeTurnSend: { run: (_ctx, turn) => ({ action: "rewrite", prompt: turn.thread.id }) },
        },
      },
    });`);

    const launched: ThreadLaunch.ThreadLaunchInput[] = [];

    yield* ThreadMessageIntake.launchThread({
      commandId: CommandId.make("launch-1"),
      projectId: ProjectId.make("project-1"),
      title: "New",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { text: "hello", attachments: [] },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            allocateThreadId: () => Effect.succeed(ThreadId.make("thread-minted")),
            launch: (input) => {
              launched.push(input);

              return Effect.die("Stop after intake");
            },
          }),
          Layer.succeed(AddonHost, host),
          Layer.succeed(AddonBridge, bridge.service),
        ),
      ),
      Effect.exit,
    );

    expect(launched).toMatchObject([
      { threadId: "thread-minted", initialMessage: { text: "thread-minted" } },
    ]);
  }).pipe(Effect.provide(Layer.merge(layerIntakeTest, AddonTestkit.services)), Effect.scoped),
);
