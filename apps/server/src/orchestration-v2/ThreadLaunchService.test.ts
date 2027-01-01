import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapterSupport.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly managedFolders?: Partial<ManagedProjectFolders.ManagedProjectFolders["Service"]>;
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [codexAdapter]),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some(project)
                : id === otherProjectId
                  ? Option.some({
                      ...project,
                      id: otherProjectId,
                      title: "Other",
                      workspaceRoot: "/other-repo",
                    })
                  : Option.none(),
            ),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
          ...options.managedFolders,
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });

      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;

const claudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: claudeModelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

/** A launch fixture over a fresh `main` repository, for the coding confirmation tests. */
const makeHarness = (options: Omit<LaunchFixtureOptions, "workspaceRoot"> = {}) => ({
  layer: Layer.unwrap(
    Effect.map(
      makeGitRepo("launch-held-"),
      ({ repo }) => makeLaunchFixture({ ...options, workspaceRoot: repo }).layer,
    ),
  ).pipe(
    Layer.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "launch-held-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
});

const heldLaunch = (
  name: string,
  workspace: ThreadLaunch.ThreadLaunchWorkspaceStrategy = { type: "root" },
) => ({
  ...launchInput({
    command: `command:${name}`,
    thread: `thread:${name}`,
    message: "Fix the parser",
    workspace,
  }),
  codingConfirmation: { route: { kind: "jev" as const, score: 0.82 } },
});

const answerCommand = (
  name: string,
  launched: ThreadLaunch.ThreadLaunchResult,
  answer: "start" | "chat",
) => ({
  type: "thread.coding-confirmation.answer" as const,
  commandId: CommandId.make(`command:${name}:answer`),
  threadId: launched.threadId,
  requestId: launched.projection.runtimeRequests[0]!.id,
  answer,
});

const shellSummaryOf = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    const fromProjection = (yield* threads.getThreadShell(threadId))?.pendingRuntimeRequest ?? null;

    const fromSnapshot =
      (yield* threads.getShellSnapshot()).threads.find((thread) => thread.id === threadId)
        ?.pendingRuntimeRequest ?? null;

    return { fromProjection, fromSnapshot };
  });

const releaseEffectsOf = (commandId: string, runId: RunId) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;

    return (yield* outbox.listByCommandId(CommandId.make(`${commandId}:release`))).filter(
      (effect) => effect.request.type === "provider-turn.start" && effect.request.runId === runId,
    );
  });

it.live("holds a launch's first run behind a pending coding confirmation", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(heldLaunch("held-launch"));
    const { projection } = launched;
    const run = projection.runs[0]!;

    assert.equal(projection.thread.projectId, projectId);
    assert.deepEqual(
      projection.messages.map((message) => message.text),
      ["Fix the parser"],
    );
    assert.equal(run.status, "preparing");
    assert.isFalse(
      projection.turnItems.some(
        (item) => item.type === "command_execution" && item.input === "Preparing workspace",
      ),
    );

    const [request, ...others] = projection.runtimeRequests;
    assert.isEmpty(others);
    assert.equal(request?.id, `coding-confirmation:${run.id}`);
    assert.equal(request?.nodeId, run.rootNodeId);
    assert.equal(request?.kind, "coding_confirmation");
    assert.equal(request?.status, "pending");
    assert.deepEqual(request?.responseCapability, { type: "message" });
    assert.deepEqual(request?.codingConfirmation, { route: { kind: "jev", score: 0.82 } });

    // Preparation is what releases a run, and it waits for the answer.
    assert.isEmpty(yield* releaseEffectsOf("command:held-launch", run.id));
    assert.isEmpty(
      (yield* threads.getThreadProjection(launched.threadId)).runs.filter(
        (candidate) => candidate.status !== "preparing",
      ),
    );
  }).pipe(Effect.provide(harness.layer));
});

it.live("shows a held thread as waiting on the user in both shell paths until answered", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(heldLaunch("held-shell"));
    const request = launched.projection.runtimeRequests[0]!;

    const waiting = {
      id: request.id,
      kind: "user_input" as const,
      createdAt: request.createdAt,
      blocking: true,
      userOnly: true,
    };

    assert.deepEqual(yield* shellSummaryOf(threads, launched.threadId), {
      fromProjection: waiting,
      fromSnapshot: waiting,
    });

    yield* launches.answerCodingConfirmation(answerCommand("held-shell", launched, "start"));
    yield* preparationSettled(launched.threadId);

    assert.deepEqual(yield* shellSummaryOf(threads, launched.threadId), {
      fromProjection: null,
      fromSnapshot: null,
    });
  }).pipe(Effect.provide(harness.layer));
});

it.live("runs the held turn in the project when the user answers start", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;

    const launched = yield* launches.launch(
      heldLaunch("held-start", { type: "worktree", baseRef: "main" }),
    );

    assert.isNull(launched.projection.thread.worktreePath);
    const run = launched.projection.runs[0]!;
    yield* launches.answerCodingConfirmation(answerCommand("held-start", launched, "start"));
    const projection = yield* preparationSettled(launched.threadId);

    assert.deepEqual(
      projection.runtimeRequests.map((request) => [request.status, request.decision]),
      [["resolved", "accept"]],
    );
    assert.equal(projection.thread.projectId, projectId);
    assert.isTrue(
      projection.turnItems.some(
        (item) => item.type === "command_execution" && item.input === "Preparing workspace",
      ),
    );
    assert.isNotNull(projection.thread.worktreePath);
    assert.equal(projection.runs[0]?.status, "starting");
    assert.lengthOf(yield* releaseEffectsOf(`coding-confirmation:${run.id}:prepare`, run.id), 1);
    assert.equal((yield* threads.getThreadProjection(launched.threadId)).runs.length, 1);
  }).pipe(Effect.provide(harness.layer));
});

it.live.each([
  { name: "scratch folder", folder: Option.some("/scratch/fix-parser"), expected: "existing" },
  { name: "no folder", folder: Option.none<string>(), expected: "root" },
] as const)("moves the same thread to Chats when the user answers chat ($name)", (scenario) => {
  const harness = makeHarness({
    managedFolders: {
      ensureScratchProject: Effect.succeed({ projectId: otherProjectId }),
      folderForThread: () => Effect.succeed(scenario.folder),
    },
  });

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;

    const input = heldLaunch(`held-chat-${scenario.expected}`, {
      type: "worktree",
      baseRef: "main",
    });

    const launched = yield* launches.launch(input);
    const run = launched.projection.runs[0]!;

    yield* launches.answerCodingConfirmation(
      answerCommand(`held-chat-${scenario.expected}`, launched, "chat"),
    );
    const projection = yield* preparationSettled(launched.threadId);

    assert.equal(projection.thread.id, launched.threadId);
    assert.equal(projection.thread.projectId, otherProjectId);
    assert.equal(projection.thread.worktreePath, Option.getOrNull(scenario.folder));
    assert.isNull(projection.thread.branch);
    assert.deepEqual(
      projection.runs[0]?.workspacePreparation,
      scenario.expected === "existing"
        ? { type: "existing_worktree", worktreePath: "/scratch/fix-parser" }
        : { type: "root" },
    );
    assert.deepEqual(
      projection.runtimeRequests.map((request) => [request.status, request.decision]),
      [["resolved", "decline"]],
    );
    assert.deepEqual(
      projection.messages.map((message) => message.id),
      launched.projection.messages.map((message) => message.id),
    );
    assert.lengthOf(yield* releaseEffectsOf(`coding-confirmation:${run.id}:prepare`, run.id), 1);
  }).pipe(Effect.provide(harness.layer));
});

it.live("refuses to resolve a coding confirmation any way but the user's answer", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(heldLaunch("held-guard"));
    const answer = answerCommand("held-guard", launched, "start");

    const responded = yield* threads
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("command:held-guard:respond"),
        threadId: launched.threadId,
        requestId: answer.requestId,
        decision: "accept",
      })
      .pipe(Effect.flip);

    const direct = yield* threads
      .dispatch({ ...answer, commandId: CommandId.make("command:held-guard:direct") })
      .pipe(Effect.flip);

    const afterAnswered = yield* launches.answerCodingConfirmation(answer);
    yield* preparationSettled(launched.threadId);

    const again = yield* launches
      .answerCodingConfirmation({
        ...answer,
        commandId: CommandId.make("command:held-guard:answer-again"),
        answer: "chat",
      })
      .pipe(Effect.flip);

    assert.equal(responded._tag, "OrchestratorDispatchError");
    assert.equal(direct._tag, "OrchestratorDispatchError");
    assert.isAbove(afterAnswered.sequence, 0);
    assert.equal(again._tag, "OrchestratorDispatchError");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.deepEqual(
      projection.runtimeRequests.map((request) => request.decision),
      ["accept"],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.live("refuses the other answer while the first is still preparing", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(heldLaunch("held-race"));
    yield* launches.answerCodingConfirmation(answerCommand("held-race", launched, "start"));

    const chat = yield* launches
      .answerCodingConfirmation({
        ...answerCommand("held-race", launched, "chat"),
        commandId: CommandId.make("command:held-race:answer-chat"),
      })
      .pipe(Effect.flip);

    const projection = yield* preparationSettled(launched.threadId);

    assert.equal(chat._tag, "OrchestratorDispatchError");
    assert.include(String(chat.cause), "already has an answer");
    assert.equal(projection.thread.projectId, projectId);
    assert.deepEqual(
      projection.runtimeRequests.map((request) => request.decision),
      ["accept"],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.live("returns the receipt when an answer is replayed after the run started", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const launched = yield* launches.launch(heldLaunch("held-replay"));
    const run = launched.projection.runs[0]!;
    const answer = answerCommand("held-replay", launched, "start");

    yield* launches.answerCodingConfirmation(answer);
    yield* preparationSettled(launched.threadId);

    const replayed = yield* launches.answerCodingConfirmation(answer);

    assert.isAbove(replayed.sequence, 0);
    assert.lengthOf(yield* releaseEffectsOf(`coding-confirmation:${run.id}:prepare`, run.id), 1);
  }).pipe(Effect.provide(harness.layer));
});

it.live("rejects a coding confirmation that does not open a thread's first deferred run", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;

    const launched = yield* launches.launch(
      launchInput({ command: "held-late", thread: "thread:held-late", message: "First" }),
    );

    yield* preparationSettled(launched.threadId);

    const held = (mode: "start_immediately" | "defer_start", suffix: string) =>
      threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:held-late:${suffix}`),
          threadId: launched.threadId,
          messageId: MessageId.make(`message:held-late:${suffix}`),
          createdBy: "user",
          creationSource: "web",
          text: "Second",
          attachments: [],
          dispatchMode: { type: mode },
          codingConfirmation: { route: { kind: "picked" } },
        })
        .pipe(Effect.flip);

    assert.equal((yield* held("defer_start", "later"))._tag, "OrchestratorDispatchError");
    assert.equal((yield* held("start_immediately", "immediate"))._tag, "OrchestratorDispatchError");
  }).pipe(Effect.provide(harness.layer));
});

it.live.each(["thread.archive", "thread.stop"] as const)(
  "%s leaves no pending coding confirmation behind",
  (type) => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(heldLaunch(`held-${type}`));

      yield* threads.dispatch({
        type,
        commandId: CommandId.make(`command:held-${type}:end`),
        threadId: launched.threadId,
      });

      const projection = yield* threads.getThreadProjection(launched.threadId);
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        [type === "thread.archive" ? "cancelled" : "interrupted"],
      );
      assert.deepEqual(
        projection.runtimeRequests.map((request) => request.status),
        ["cancelled"],
      );
      assert.deepEqual(yield* shellSummaryOf(threads, launched.threadId), {
        fromProjection: null,
        fromSnapshot: null,
      });

      const answered = yield* launches
        .answerCodingConfirmation(answerCommand(`held-${type}`, launched, "start"))
        .pipe(Effect.flip);

      assert.equal(answered._tag, "OrchestratorDispatchError");
      assert.include(String(answered.cause), "was cancelled");
    }).pipe(Effect.provide(harness.layer));
  },
);

it.live("queues a follow-up behind a held first run without starting it", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(heldLaunch("held-follow-up"));

    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:held-follow-up:message"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:held-follow-up"),
      createdBy: "user",
      creationSource: "web",
      text: "Also add tests",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });

    const projection = yield* threads.getThreadProjection(launched.threadId);

    assert.deepEqual(
      projection.runs.map((run) => run.status),
      ["preparing", "queued"],
    );
    assert.equal(projection.runtimeRequests[0]?.status, "pending");
    assert.isEmpty(
      yield* releaseEffectsOf("command:held-follow-up:message", projection.runs[1]!.id),
    );
  }).pipe(Effect.provide(harness.layer));
});

const chatFolders = {
  ensureScratchProject: Effect.succeed({ projectId: otherProjectId }),
};

const sendCommand = (name: string, threadId: ThreadId) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(`command:${name}`),
  threadId,
  messageId: MessageId.make(`message:${name}`),
  createdBy: "user" as const,
  creationSource: "web" as const,
  text: `Message ${name}`,
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
});

const startEffectsOf = (commandId: string, runId: RunId) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;

    return (yield* outbox.listByCommandId(CommandId.make(commandId))).filter(
      (effect) => effect.request.type === "provider-turn.start" && effect.request.runId === runId,
    );
  });

/** A held first run that Stop cancelled, with a follow-up queued behind it. */
const stoppedHeldThread = (name: string) =>
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(heldLaunch(name));
    yield* threads.dispatch(sendCommand(`${name}:queued`, launched.threadId));

    yield* threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`command:${name}:stop`),
      threadId: launched.threadId,
    });

    const projection = yield* threads.getThreadProjection(launched.threadId);

    return {
      launched,
      queuedRun: projection.runs.find((run) => run.status === "queued")!,
    };
  });

/** The one pending request of a run held again. */
const freshHold = (projection: OrchestrationV2ThreadProjection, runId: RunId) => {
  const run = projection.runs.find((candidate) => candidate.id === runId)!;
  assert.equal(run.status, "preparing");

  const pending = projection.runtimeRequests.filter((request) => request.status === "pending");
  assert.lengthOf(pending, 1);
  const [request] = pending;
  assert.equal(request!.id, `coding-confirmation:${runId}`);
  assert.equal(request!.nodeId, run.rootNodeId);
  assert.deepEqual(request!.codingConfirmation, { route: { kind: "jev", score: 0.82 } });
  assert.isFalse(projection.checkpointScopes.some((scope) => scope.runId === runId));

  return request!;
};

it.live("holds a send after Stop again, and Start runs it in the project", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched } = yield* stoppedHeldThread("reheld-send");
    const send = sendCommand("reheld-send:again", launched.threadId);
    yield* threads.dispatch(send);

    const held = yield* threads.getThreadProjection(launched.threadId);
    const run = held.runs.find((candidate) => candidate.userMessageId === send.messageId)!;
    const request = freshHold(held, run.id);
    assert.deepEqual(held.runs.map((candidate) => candidate.status).toSorted(), [
      "interrupted",
      "preparing",
      "queued",
    ]);
    assert.isEmpty(yield* startEffectsOf(send.commandId, run.id));

    yield* launches.answerCodingConfirmation({
      ...answerCommand("reheld-send", launched, "start"),
      requestId: request.id,
    });
    const started = yield* preparationSettled(launched.threadId);

    assert.equal(started.runs.find((candidate) => candidate.id === run.id)?.status, "starting");
    assert.equal(started.thread.projectId, projectId);
    assert.lengthOf(yield* releaseEffectsOf(`${request.id}:prepare`, run.id), 1);
    assert.deepEqual(
      started.runtimeRequests.map((candidate) => candidate.status),
      ["cancelled", "resolved"],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.live.each(["queued-run.start", "queue.resume"] as const)(
  "holds the queued follow-up again when %s follows Stop",
  (type) => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { launched, queuedRun } = yield* stoppedHeldThread(`reheld-${type}`);
      const commandId = CommandId.make(`command:reheld-${type}:start`);

      yield* threads.dispatch(
        type === "queued-run.start"
          ? { type, commandId, threadId: launched.threadId, runId: queuedRun.id }
          : { type, commandId, threadId: launched.threadId },
      );

      const held = yield* threads.getThreadProjection(launched.threadId);
      const request = freshHold(held, queuedRun.id);
      assert.isTrue(
        held.turnItems.some((item) => item.type === "user_message" && item.runId === queuedRun.id),
      );
      assert.isEmpty(
        yield* startEffectsOf(`command:system:start-queued:${queuedRun.id}`, queuedRun.id),
      );

      yield* launches.answerCodingConfirmation({
        ...answerCommand(`reheld-${type}`, launched, "start"),
        requestId: request.id,
      });
      const started = yield* preparationSettled(launched.threadId);

      assert.equal(
        started.runs.find((candidate) => candidate.id === queuedRun.id)?.status,
        "starting",
      );
      assert.lengthOf(yield* releaseEffectsOf(`${request.id}:prepare`, queuedRun.id), 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.live("holds a send after archive and unarchive again", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(heldLaunch("reheld-archive"));

    for (const type of ["thread.archive", "thread.unarchive"] as const) {
      yield* threads.dispatch({
        type,
        commandId: CommandId.make(`command:reheld-archive:${type}`),
        threadId: launched.threadId,
      });
    }

    const send = sendCommand("reheld-archive:again", launched.threadId);
    yield* threads.dispatch(send);

    const held = yield* threads.getThreadProjection(launched.threadId);
    const run = held.runs.find((candidate) => candidate.userMessageId === send.messageId)!;
    freshHold(held, run.id);
    assert.isEmpty(yield* startEffectsOf(send.commandId, run.id));
  }).pipe(Effect.provide(harness.layer));
});

it.live("moves a thread held again to Chats when the user keeps it as chat", () => {
  const harness = makeHarness({ managedFolders: chatFolders });

  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched } = yield* stoppedHeldThread("reheld-chat");
    const send = sendCommand("reheld-chat:again", launched.threadId);
    yield* threads.dispatch(send);

    const held = yield* threads.getThreadProjection(launched.threadId);
    const run = held.runs.find((candidate) => candidate.userMessageId === send.messageId)!;
    const request = freshHold(held, run.id);

    yield* launches.answerCodingConfirmation({
      ...answerCommand("reheld-chat", launched, "chat"),
      requestId: request.id,
    });
    const settled = yield* preparationSettled(launched.threadId);

    assert.equal(settled.thread.projectId, otherProjectId);
    assert.equal(settled.runs.find((candidate) => candidate.id === run.id)?.status, "starting");
    assert.deepEqual(
      settled.runtimeRequests.map((candidate) => [candidate.status, candidate.decision]),
      [
        ["cancelled", undefined],
        ["resolved", "decline"],
      ],
    );
    assert.lengthOf(yield* releaseEffectsOf(`${request.id}:prepare`, run.id), 1);
  }).pipe(Effect.provide(harness.layer));
});

it.live.each(["message.dispatch", "queued-run.start"] as const)(
  "starts a %s with no card once the project is confirmed meanwhile",
  (type) => {
    const harness = makeHarness({
      serverSettings: {
        projectSettingsOverrides: { [projectId]: { codingConfirmed: true } },
      },
    });

    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { launched, queuedRun } = yield* stoppedHeldThread(`confirmed-${type}`);

      const send = sendCommand(`confirmed-${type}:again`, launched.threadId);
      const commandId = CommandId.make(`command:confirmed-${type}:start`);

      yield* threads.dispatch(
        type === "message.dispatch"
          ? send
          : { type, commandId, threadId: launched.threadId, runId: queuedRun.id },
      );

      const started = yield* threads.getThreadProjection(launched.threadId);

      const run =
        type === "message.dispatch"
          ? started.runs.find((candidate) => candidate.userMessageId === send.messageId)!
          : queuedRun;

      assert.equal(started.runs.find((candidate) => candidate.id === run.id)?.status, "starting");
      assert.deepEqual(
        started.runtimeRequests.map((request) => request.status),
        ["cancelled"],
      );

      assert.lengthOf(
        yield* startEffectsOf(
          type === "message.dispatch"
            ? send.commandId
            : `command:system:start-queued:${queuedRun.id}`,
          run.id,
        ),
        1,
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.live.each(["start", "chat"] as const)(
  "does not hold a send after Stop once the user answered %s",
  (answer) => {
    const harness = makeHarness({ managedFolders: chatFolders });

    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const launched = yield* launches.launch(heldLaunch(`answered-${answer}`));

      yield* launches.answerCodingConfirmation(
        answerCommand(`answered-${answer}`, launched, answer),
      );
      yield* preparationSettled(launched.threadId);

      yield* threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`command:answered-${answer}:stop`),
        threadId: launched.threadId,
      });

      const send = sendCommand(`answered-${answer}:again`, launched.threadId);
      yield* threads.dispatch(send);

      const projection = yield* threads.getThreadProjection(launched.threadId);
      const run = projection.runs.find((candidate) => candidate.userMessageId === send.messageId)!;

      assert.equal(run.status, "starting");
      assert.deepEqual(
        projection.runtimeRequests.map((request) => request.status),
        ["resolved"],
      );
      assert.lengthOf(yield* startEffectsOf(send.commandId, run.id), 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.live("holds a send that switches provider after Stop again", () => {
  const harness = makeHarness({ adapters: [codexAdapter, claudeAdapter] });

  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { launched } = yield* stoppedHeldThread("reheld-switch");

    const send = {
      ...sendCommand("reheld-switch:again", launched.threadId),
      modelSelection: claudeModelSelection,
    };

    yield* threads.dispatch(send);

    const held = yield* threads.getThreadProjection(launched.threadId);
    const run = held.runs.find((candidate) => candidate.userMessageId === send.messageId)!;
    freshHold(held, run.id);
    assert.equal(run.providerInstanceId, claudeModelSelection.instanceId);
    assert.isEmpty(yield* startEffectsOf(send.commandId, run.id));
  }).pipe(Effect.provide(harness.layer));
});

it.live.each([
  { type: "root", branch: "main" },
  { type: "existing_worktree", worktreePath: "/wt/x", branch: "feat/x" },
] as const)(
  "keeps the thread's branch when Start runs a send held again in a $type workspace",
  (workspace) => {
    const harness = makeHarness();

    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;

      const launched = yield* launches.launch(heldLaunch("reheld-branch", workspace));

      yield* threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:reheld-branch:stop"),
        threadId: launched.threadId,
      });

      const send = sendCommand("reheld-branch:again", launched.threadId);
      yield* threads.dispatch(send);

      const held = yield* threads.getThreadProjection(launched.threadId);
      const run = held.runs.find((candidate) => candidate.userMessageId === send.messageId)!;
      const request = freshHold(held, run.id);

      yield* launches.answerCodingConfirmation({
        ...answerCommand("reheld-branch", launched, "start"),
        requestId: request.id,
      });
      const started = yield* preparationSettled(launched.threadId);

      assert.equal(started.thread.branch, workspace.branch);
      assert.equal(
        started.thread.worktreePath,
        "worktreePath" in workspace ? workspace.worktreePath : null,
      );
    }).pipe(Effect.provide(harness.layer));
  },
);

it.live("starts a send with no card once an agent has run in the thread", () => {
  const harness = makeHarness();

  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { launched } = yield* stoppedHeldThread("reheld-ran");
    const [first] = (yield* threads.getThreadProjection(launched.threadId)).runs;
    const now = yield* DateTime.now;

    // The launch harness runs no provider, so this stands in for a turn that started.
    yield* projections.apply({
      id: EventId.make("event:reheld-ran:started"),
      type: "run.updated",
      threadId: launched.threadId,
      runId: first!.id,
      occurredAt: now,
      payload: { ...first!, startedAt: now },
    });

    const send = sendCommand("reheld-ran:again", launched.threadId);
    yield* threads.dispatch(send);

    const projection = yield* threads.getThreadProjection(launched.threadId);
    const run = projection.runs.find((candidate) => candidate.userMessageId === send.messageId)!;

    assert.equal(run.status, "starting");
    assert.deepEqual(
      projection.runtimeRequests.map((request) => request.status),
      ["cancelled"],
    );
    assert.lengthOf(yield* startEffectsOf(send.commandId, run.id), 1);
  }).pipe(Effect.provide(harness.layer));
});
