import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ChatsFolderMigration from "./ChatsFolderMigration.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";
import * as ProjectService from "./ProjectService.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");

// SAFETY: test fixture; the orchestrator reads only these adapter members and never opens a session.
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by migration tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  // SAFETY: test fixture; the runtime reads only getSnapshot from the instance snapshot.
  snapshot: { getSnapshot: Effect.succeed({}) } as ProviderInstance["snapshot"],
  orchestrationAdapter,
  // SAFETY: test fixture; these tests never generate text through the instance.
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerProviderInstances = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerEnrichment = Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
  peek: () =>
    Effect.succeed({
      repositoryIdentity: null,
      faviconPath: null,
      repositoryIdentityResolved: false,
    }),
  getAvailable: () =>
    Effect.succeed({
      repositoryIdentity: null,
      faviconPath: null,
      repositoryIdentityResolved: false,
    }),
  invalidate: () => Effect.void,
});

const layerVcs = VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer));

const layerGit = Layer.mergeAll(
  GitWorkflow.layer.pipe(
    Layer.provide(layerVcs),
    Layer.provide(Layer.mock(GitManager.GitManager)({})),
  ),
  CheckpointStore.layer.pipe(Layer.provide(layerVcs)),
  layerNoTaskFolders,
).pipe(Layer.provideMerge(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))));

// Real projects, threads and folders over an in-memory database and a temp base dir.
const layer = (baseDir: string) =>
  ChatsFolderMigration.layer.pipe(
    Layer.provideMerge(ManagedProjectFolders.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        RuntimeLayer.layer,
        RuntimeLayer.layerEventSink,
        ProjectStore.layer,
        ProjectionStore.layer,
        EffectOutbox.layer,
        ThreadCommandExecutor.layer,
      ).pipe(Layer.provideMerge(RuntimeLayer.layerProjectService)),
    ),
    Layer.provide(layerEnrichment),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(layerGit),
    Layer.provide(layerProviderInstances),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => Effect.die("unused title link"),
        }),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provide(FetchHttpClient.layer),
  );

const SYSTEM_PROJECT_ID = ProjectId.make("chats-migration-system");

const withBaseDir = <A, E>(
  body: (input: {
    readonly baseDir: string;
    readonly legacyRoot: string;
    readonly chatsRoot: string;
  }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layer>>>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Scoped: the temp base dir and everything under it is removed after each test.
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-chats-migration-" });

    return yield* body({
      baseDir,
      legacyRoot: path.resolve(baseDir, "scratch"),
      chatsRoot: path.resolve(baseDir, "chats"),
    }).pipe(Effect.provide(layer(baseDir)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const EMPTY_REPORT: ChatsFolderMigration.ChatsFolderMigrationReport = {
  moved: 0,
  repointed: 0,
  skipped: [],
  legacyRootRemoved: false,
};

const runMigration = Effect.flatMap(
  ChatsFolderMigration.ChatsFolderMigration,
  (migration) => migration.run,
);

/** The old layout's system project, as the previous version created it. */
const seedLegacyProject = Effect.fn(function* (legacyRoot: string, title: string = "No project") {
  const fileSystem = yield* FileSystem.FileSystem;
  const projects = yield* ProjectService.ProjectService;
  yield* fileSystem.makeDirectory(legacyRoot, { recursive: true });
  yield* projects.create({
    commandId: CommandId.make("chats-migration-seed-project"),
    projectId: SYSTEM_PROJECT_ID,
    title,
    workspaceRoot: legacyRoot,
  });
});

const makeFolder = Effect.fn(function* (folder: string, files: Record<string, string> = {}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(folder, { recursive: true });

  for (const [name, contents] of Object.entries(files)) {
    yield* fileSystem.makeDirectory(path.dirname(path.join(folder, name)), { recursive: true });
    yield* fileSystem.writeFileString(path.join(folder, name), contents);
  }
});

const createThread = Effect.fn(function* (
  id: string,
  worktreePath: string,
  projectId: ProjectId = SYSTEM_PROJECT_ID,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(id);
  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`${id}:create`),
    threadId,
    projectId,
    title: id,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
  });

  return threadId;
});

const archiveThread = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make(`${threadId}:archive`),
      threadId,
    }),
  );

// No effect worker runs here, so the run stays unfinished.
const startRun = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${threadId}:send`),
      threadId,
      messageId: MessageId.make(`${threadId}:send`),
      text: "Keep working.",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }),
  );

const worktreeOf = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.getThreadShell(threadId),
  ).pipe(Effect.map((shell) => shell?.worktreePath));

const systemProject = Effect.flatMap(ProjectService.ProjectService, (projects) =>
  projects.getById(SYSTEM_PROJECT_ID),
).pipe(Effect.map(Option.getOrThrow));

const exists = (target: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.exists(target));

const readFile = (target: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.readFileString(target));

it.effect("leaves a fresh base dir alone", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* runMigration, EMPTY_REPORT);
      assert.isFalse(yield* exists(legacyRoot));
      assert.isFalse(yield* exists(chatsRoot));
      const projects = yield* ProjectService.ProjectService;
      assert.lengthOf((yield* projects.snapshot).projects, 0);
    }),
  ),
);

it.effect("moves every chat folder under chats and repoints its threads", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* seedLegacyProject(legacyRoot);
      const shared = path.join(legacyRoot, "2026-01-01-shared-aaaa1111");
      const archived = path.join(legacyRoot, "2026-01-02-archived-bbbb2222");
      const withFiles = path.join(legacyRoot, "2026-01-03-files-cccc3333");
      yield* makeFolder(shared);
      yield* makeFolder(archived, { "notes.md": "archived notes" });
      yield* makeFolder(withFiles, { "a.txt": "alpha", "nested/b.txt": "beta" });

      const first = yield* createThread("shared-first", shared);
      const second = yield* createThread("shared-second", shared);
      const archivedThread = yield* createThread("archived", archived);
      yield* archiveThread(archivedThread);
      const filesThread = yield* createThread("files", withFiles);

      const report = yield* runMigration;
      assert.deepEqual(report, {
        moved: 3,
        repointed: 4,
        skipped: [],
        legacyRootRemoved: true,
      });

      const at = (folder: string) => path.join(chatsRoot, path.basename(folder));
      assert.equal(yield* worktreeOf(first), at(shared));
      assert.equal(yield* worktreeOf(second), at(shared));
      assert.equal(yield* worktreeOf(archivedThread), at(archived));
      assert.equal(yield* worktreeOf(filesThread), at(withFiles));
      assert.equal(yield* readFile(path.join(at(archived), "notes.md")), "archived notes");
      assert.equal(yield* readFile(path.join(at(withFiles), "a.txt")), "alpha");
      assert.equal(yield* readFile(path.join(at(withFiles), "nested", "b.txt")), "beta");
      assert.isFalse(yield* exists(legacyRoot));

      const project = yield* systemProject;
      assert.equal(project.id, SYSTEM_PROJECT_ID);
      assert.equal(project.workspaceRoot, chatsRoot);
      assert.equal(project.title, "Chats");

      const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
      assert.isTrue(yield* managedFolders.isScratchProject(SYSTEM_PROJECT_ID));
      const again = yield* managedFolders.ensureScratchProject;
      assert.equal(again.projectId, SYSTEM_PROJECT_ID);

      assert.deepEqual(yield* runMigration, EMPTY_REPORT);
      assert.equal(yield* worktreeOf(first), at(shared));
    }),
  ),
);

it.effect("re-roots an empty legacy project and removes its folder", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      yield* seedLegacyProject(legacyRoot);
      assert.deepEqual(yield* runMigration, { ...EMPTY_REPORT, legacyRootRemoved: true });
      assert.equal((yield* systemProject).workspaceRoot, chatsRoot);
      assert.isTrue(yield* exists(chatsRoot));
    }),
  ),
);

it.effect("re-roots the system project even when its legacy folder is gone", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      yield* seedLegacyProject(legacyRoot);
      yield* fileSystem.remove(legacyRoot);
      assert.deepEqual(yield* runMigration, EMPTY_REPORT);
      assert.equal((yield* systemProject).workspaceRoot, chatsRoot);
      assert.equal((yield* systemProject).title, "Chats");
    }),
  ),
);

it.effect("finishes a move that stopped after the rename", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* seedLegacyProject(legacyRoot);
      const folder = path.join(legacyRoot, "2026-01-01-interrupted-dddd4444");
      yield* makeFolder(folder, { "work.txt": "kept" });
      const threadId = yield* createThread("interrupted", folder);

      // The crash: the folder moved, the thread still names the old path.
      yield* fileSystem.makeDirectory(chatsRoot);
      const moved = path.join(chatsRoot, path.basename(folder));
      yield* fileSystem.rename(folder, moved);

      assert.deepEqual(yield* runMigration, {
        moved: 0,
        repointed: 1,
        skipped: [],
        legacyRootRemoved: true,
      });
      assert.equal(yield* worktreeOf(threadId), moved);
      assert.equal(yield* readFile(path.join(moved, "work.txt")), "kept");
    }),
  ),
);

it.effect("leaves a chat with unfinished work where it is until a later start", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* seedLegacyProject(legacyRoot);
      const busy = path.join(legacyRoot, "2026-01-01-busy-eeee5555");
      const idle = path.join(legacyRoot, "2026-01-01-idle-ffff6666");
      yield* makeFolder(busy, { "draft.txt": "in progress" });
      yield* makeFolder(idle);
      const busyThread = yield* createThread("busy", busy);
      const idleThread = yield* createThread("idle", idle);
      yield* startRun(busyThread);

      const report = yield* runMigration;
      assert.equal(report.moved, 1);
      assert.equal(report.repointed, 1);
      assert.isFalse(report.legacyRootRemoved);
      assert.lengthOf(report.skipped, 1);
      assert.equal(report.skipped[0]?.folder, busy);
      assert.match(report.skipped[0]?.reason ?? "", /unfinished work/);

      assert.equal(yield* worktreeOf(busyThread), busy);
      assert.equal(yield* readFile(path.join(busy, "draft.txt")), "in progress");
      assert.isFalse(yield* exists(path.join(chatsRoot, path.basename(busy))));
      assert.equal(yield* worktreeOf(idleThread), path.join(chatsRoot, path.basename(idle)));
      assert.equal((yield* systemProject).workspaceRoot, chatsRoot);
    }),
  ),
);

it.effect("keeps a title the user gave the system project", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      yield* seedLegacyProject(legacyRoot, "My scratchpad");
      yield* runMigration;
      const project = yield* systemProject;
      assert.equal(project.title, "My scratchpad");
      assert.equal(project.workspaceRoot, chatsRoot);
    }),
  ),
);

it.effect("leaves folders no thread uses in the legacy root and never deletes them", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* seedLegacyProject(legacyRoot);
      const orphan = path.join(legacyRoot, "2026-01-01-orphan-11112222");
      const chat = path.join(legacyRoot, "2026-01-01-chat-33334444");
      yield* makeFolder(orphan, { "left.txt": "left behind" });
      yield* makeFolder(chat);
      const threadId = yield* createThread("chat", chat);

      const report = yield* runMigration;
      assert.deepEqual(report, { moved: 1, repointed: 1, skipped: [], legacyRootRemoved: false });
      assert.equal(yield* readFile(path.join(orphan, "left.txt")), "left behind");
      assert.equal(yield* worktreeOf(threadId), path.join(chatsRoot, path.basename(chat)));
    }),
  ),
);

it.effect("skips a folder that exists in both roots and touches neither", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* seedLegacyProject(legacyRoot);
      const name = "2026-01-01-clash-55556666";
      const old = path.join(legacyRoot, name);
      const taken = path.join(chatsRoot, name);
      yield* makeFolder(old, { "old.txt": "old" });
      yield* makeFolder(taken, { "new.txt": "new" });
      const threadId = yield* createThread("clash", old);

      const report = yield* runMigration;
      assert.equal(report.moved, 0);
      assert.equal(report.repointed, 0);
      assert.isFalse(report.legacyRootRemoved);
      assert.deepEqual(
        report.skipped.map((entry) => entry.folder),
        [old],
      );
      assert.equal(yield* readFile(path.join(old, "old.txt")), "old");
      assert.equal(yield* readFile(path.join(taken, "new.txt")), "new");
      assert.isFalse(yield* exists(path.join(taken, "old.txt")));
      assert.equal(yield* worktreeOf(threadId), old);
    }),
  ),
);

it.effect("skips a chat whose folder is missing from both roots", () =>
  withBaseDir(({ legacyRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* seedLegacyProject(legacyRoot);
      const gone = path.join(legacyRoot, "2026-01-01-gone-77778888");
      const threadId = yield* createThread("gone", gone);

      const report = yield* runMigration;
      assert.deepEqual(
        report.skipped.map((entry) => entry.folder),
        [gone],
      );
      assert.equal(yield* worktreeOf(threadId), gone);
    }),
  ),
);

it.effect("migrates only the system project's chats directly inside the legacy root", () =>
  withBaseDir(({ baseDir, legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const projects = yield* ProjectService.ProjectService;
      yield* seedLegacyProject(legacyRoot);
      const otherRoot = path.join(baseDir, "elsewhere");
      yield* makeFolder(otherRoot);
      const otherProject = ProjectId.make("chats-migration-other");
      yield* projects.create({
        commandId: CommandId.make("chats-migration-other-project"),
        projectId: otherProject,
        title: "Elsewhere",
        workspaceRoot: otherRoot,
      });

      const nested = path.join(legacyRoot, "2026-01-01-outer-9999aaaa", "inner");
      const foreign = path.join(legacyRoot, "2026-01-01-foreign-bbbbcccc");
      const padded = path.join(legacyRoot, "2026-01-01-padded-ddddeeee");
      yield* makeFolder(nested);
      yield* makeFolder(foreign);
      yield* makeFolder(padded);
      const nestedThread = yield* createThread("nested", nested);
      const foreignThread = yield* createThread("foreign", foreign, otherProject);
      // A stored path with a trailing separator still names the folder.
      const paddedThread = yield* createThread("padded", `${padded}${path.sep}`);

      const report = yield* runMigration;
      assert.deepEqual(report, { moved: 1, repointed: 1, skipped: [], legacyRootRemoved: false });
      assert.equal(yield* worktreeOf(nestedThread), nested);
      assert.equal(yield* worktreeOf(foreignThread), foreign);
      assert.equal(yield* worktreeOf(paddedThread), path.join(chatsRoot, path.basename(padded)));
    }),
  ),
);

it.effect("moves many chats in one start", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* seedLegacyProject(legacyRoot);
      const ids = Array.from({ length: 40 }, (_, index) => `bulk-${index}`);

      for (const id of ids) {
        const folder = path.join(legacyRoot, `2026-01-01-${id}`);
        yield* makeFolder(folder, { "id.txt": id });
        yield* createThread(id, folder);
      }

      assert.deepEqual(yield* runMigration, {
        moved: 40,
        repointed: 40,
        skipped: [],
        legacyRootRemoved: true,
      });

      for (const id of ids) {
        const folder = path.join(chatsRoot, `2026-01-01-${id}`);
        assert.equal(yield* worktreeOf(ThreadId.make(id)), folder);
        assert.equal(yield* readFile(path.join(folder, "id.txt")), id);
      }
    }),
  ),
);

it.effect("leaves everything alone when another project already owns the chats folder", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const projects = yield* ProjectService.ProjectService;
      yield* seedLegacyProject(legacyRoot);
      yield* makeFolder(chatsRoot);
      yield* projects.create({
        commandId: CommandId.make("chats-migration-squatter"),
        projectId: ProjectId.make("chats-migration-squatter"),
        title: "Squatter",
        workspaceRoot: chatsRoot,
      });
      const folder = path.join(legacyRoot, "2026-01-01-stay-ffff0000");
      yield* makeFolder(folder);
      const threadId = yield* createThread("stay", folder);

      const report = yield* runMigration;
      assert.equal(report.moved, 0);
      assert.equal(report.repointed, 0);
      assert.isFalse(report.legacyRootRemoved);
      assert.deepEqual(
        report.skipped.map((entry) => entry.folder),
        [chatsRoot],
      );
      assert.equal((yield* systemProject).workspaceRoot, legacyRoot);
      assert.equal(yield* worktreeOf(threadId), folder);
      assert.isTrue(yield* exists(folder));
    }),
  ),
);

it.effect("does nothing when the T3 home is inside a Git checkout", () =>
  withBaseDir(({ baseDir, legacyRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* seedLegacyProject(legacyRoot);
      const folder = path.join(legacyRoot, "2026-01-01-checkout-12121212");
      yield* makeFolder(folder);
      const threadId = yield* createThread("checkout", folder);
      yield* ProcessRunner.ProcessRunner.pipe(
        Effect.flatMap((runner) => runner.run({ command: "git", args: ["-C", baseDir, "init"] })),
        Effect.provide(ProcessRunner.layer),
      );

      assert.deepEqual(yield* runMigration, EMPTY_REPORT);
      assert.equal((yield* systemProject).workspaceRoot, legacyRoot);
      assert.equal(yield* worktreeOf(threadId), folder);
    }),
  ),
);

it.effect("never touches a file named scratch", () =>
  withBaseDir(({ legacyRoot }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(legacyRoot, "precious bytes");

      assert.deepEqual(yield* runMigration, EMPTY_REPORT);
      assert.equal(yield* readFile(legacyRoot), "precious bytes");
    }),
  ),
);

it.effect("migrates through a symlinked legacy root and keeps the link", () =>
  withBaseDir(({ baseDir, legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const target = path.join(baseDir, "real-scratch");
      yield* makeFolder(target);
      yield* fileSystem.symlink(target, legacyRoot);
      yield* seedLegacyProject(legacyRoot);
      const chat = path.join(legacyRoot, "2026-01-01-linked-abab1212");
      yield* makeFolder(chat, { "a.txt": "alpha" });
      const threadId = yield* createThread("linked", chat);

      const report = yield* runMigration;
      assert.deepEqual(report, { moved: 1, repointed: 1, skipped: [], legacyRootRemoved: false });
      const moved = path.join(chatsRoot, path.basename(chat));
      assert.equal(yield* worktreeOf(threadId), moved);
      assert.equal(yield* readFile(path.join(moved, "a.txt")), "alpha");
      assert.equal((yield* systemProject).workspaceRoot, chatsRoot);
      assert.equal(yield* fileSystem.readLink(legacyRoot), target);
    }),
  ),
);

it.effect("re-roots a system project registered at the symlinked legacy root's target", () =>
  withBaseDir(({ baseDir, legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const target = path.join(baseDir, "real-scratch");
      yield* makeFolder(target);
      yield* fileSystem.symlink(target, legacyRoot);
      yield* seedLegacyProject(target);
      const chat = path.join(target, "2026-01-01-target-cdcd3434");
      yield* makeFolder(chat, { "b.txt": "beta" });
      const threadId = yield* createThread("target", chat);

      const report = yield* runMigration;
      assert.deepEqual(report, { moved: 1, repointed: 1, skipped: [], legacyRootRemoved: false });
      const moved = path.join(chatsRoot, path.basename(chat));
      assert.equal(yield* worktreeOf(threadId), moved);
      assert.equal(yield* readFile(path.join(moved, "b.txt")), "beta");
      assert.equal((yield* systemProject).workspaceRoot, chatsRoot);
      assert.equal(yield* fileSystem.readLink(legacyRoot), target);
    }),
  ),
);

it.effect("finishes a chat whose old folder came back empty", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* seedLegacyProject(legacyRoot);
      const name = "2026-01-01-stuck-efef5656";
      const old = path.join(legacyRoot, name);
      const moved = path.join(chatsRoot, name);
      yield* makeFolder(old);
      yield* makeFolder(moved, { "work.txt": "kept" });
      const threadId = yield* createThread("stuck", old);

      assert.deepEqual(yield* runMigration, {
        moved: 0,
        repointed: 1,
        skipped: [],
        legacyRootRemoved: true,
      });
      assert.equal(yield* worktreeOf(threadId), moved);
      assert.equal(yield* readFile(path.join(moved, "work.txt")), "kept");
      assert.isFalse(yield* exists(old));
    }),
  ),
);

it.effect("leaves a folder another project's thread or root still uses", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const projects = yield* ProjectService.ProjectService;
      yield* seedLegacyProject(legacyRoot);
      const shared = path.join(legacyRoot, "2026-01-01-shared-1a1a2b2b");
      const promoted = path.join(legacyRoot, "2026-01-01-promoted-3c3c4d4d");
      yield* makeFolder(shared, { "s.txt": "shared" });
      yield* makeFolder(promoted, { "p.txt": "promoted" });
      const otherProject = ProjectId.make("chats-migration-promoted");
      yield* projects.create({
        commandId: CommandId.make("chats-migration-promoted-project"),
        projectId: otherProject,
        title: "Promoted",
        workspaceRoot: promoted,
      });
      const chatThread = yield* createThread("shared-chat", shared);
      const foreignThread = yield* createThread("shared-foreign", shared, otherProject);
      const promotedChat = yield* createThread("promoted-chat", promoted);

      const report = yield* runMigration;
      assert.equal(report.moved, 0);
      assert.equal(report.repointed, 0);
      assert.isFalse(report.legacyRootRemoved);
      assert.sameMembers(
        report.skipped.map((entry) => entry.folder),
        [shared, promoted],
      );
      assert.equal(yield* worktreeOf(chatThread), shared);
      assert.equal(yield* worktreeOf(foreignThread), shared);
      assert.equal(yield* worktreeOf(promotedChat), promoted);
      assert.equal(yield* readFile(path.join(shared, "s.txt")), "shared");
      assert.equal(yield* readFile(path.join(promoted, "p.txt")), "promoted");
      assert.isFalse(yield* exists(path.join(chatsRoot, path.basename(shared))));
    }),
  ),
);

it.effect("repoints a chat that works in the legacy root itself before removing it", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      yield* seedLegacyProject(legacyRoot);
      const threadId = yield* createThread("root", legacyRoot);

      assert.deepEqual(yield* runMigration, {
        moved: 0,
        repointed: 1,
        skipped: [],
        legacyRootRemoved: true,
      });
      assert.equal(yield* worktreeOf(threadId), chatsRoot);
    }),
  ),
);

it.effect("gives a short reason when it cannot run", () =>
  withBaseDir(({ legacyRoot, chatsRoot }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      yield* seedLegacyProject(legacyRoot);
      yield* fileSystem.writeFileString(chatsRoot, "not a folder");

      const report = yield* runMigration;
      assert.lengthOf(report.skipped, 1);
      assert.notInclude(report.skipped[0]?.reason ?? "", "\n");
      assert.equal(yield* readFile(chatsRoot), "not a folder");
    }),
  ),
);
