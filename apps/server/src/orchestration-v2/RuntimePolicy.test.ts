import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { buildProjectInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as ServerConfig from "../config.ts";
import * as ProjectContext from "../project/ProjectContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");

const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
  readonly projectId?: ProjectId;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");

  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: input.projectId ?? projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");

const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);

// SAFETY: RuntimePolicy reads only snapshot.getSnapshot().supportedRuntimeModes from an instance.
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };

const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = Layer.mock(WorkspaceFolders.WorkspaceFolders)({
  forThread: (input) =>
    Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace),
});

const layerServerConfigTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "runtime-policy-test",
}).pipe(Layer.provide(NodeServices.layer));

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  layerWorkspaceFolders: Layer.Layer<WorkspaceFolders.WorkspaceFolders> = layerWorkspaceFoldersTest,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
  projectShells: Effect.Effect<
    ReadonlyArray<OrchestrationProjectShell>,
    ProjectStore.ProjectStoreV2Error
  > = Effect.succeed([]),
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest(settings, policy)),
    Layer.provide(layerServerConfigTest),
    Layer.provide(layerWorkspaceFolders),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () =>
          Effect.succeedSome({
            projectId,
            title: "Project",
            workspaceRoot: "/project-root",
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            hasCustomTitle: false,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            trackedFolders: [],
            pinnedAt: null,
            archivedAt: null,
            parentProjectId: null,
            createdAt: "2026-06-21T00:00:00.000Z",
            updatedAt: "2026-06-21T00:00:00.000Z",
            deletedAt: null,
          }),
        listShells: () => projectShells,
      }),
    ),
  );

const layerTest = layerWithPolicy();

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeServices.layer),
);

const layerTaskFolderPolicy = layerWithPolicy(
  undefined,
  WorkspaceFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerTaskFolderStore,
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            // SAFETY: Workspace folder resolution reads only these project fields.
            Effect.succeedSome({
              projectId,
              workspaceRoot: "/project-root",
              trackedFolders: [{ name: "api", path: "/tracked/api" }],
            } as never),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
).pipe(Layer.provideMerge(layerTaskFolderStore));

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;

      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );
});

const skillInstanceId = ProviderInstanceId.make("claude");

const layerWithSkillToggles = (
  skillToggles: Record<string, Record<string, boolean>>,
  projectSkillToggles?: Record<string, Record<string, boolean>>,
) =>
  layerWithPolicy(undefined, layerWorkspaceFoldersTest, {
    skillToggles,
    projectSettingsOverrides:
      projectSkillToggles === undefined
        ? {}
        : { [projectId]: { skillToggles: projectSkillToggles } },
  });

it.layer(
  layerWithSkillToggles(
    { claude: { pdf: false, docx: false }, codex: { xlsx: false } },
    { claude: { docx: true } },
  ),
)("RuntimePolicyV2 with skills turned off", (it) => {
  it.effect("lists the skills off for the thread's project and instance", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;

      const resolved = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null }),
        modelSelection: { instanceId: skillInstanceId, model: "test-model" },
      });

      assert.deepEqual(resolved.disabledSkills, ["pdf"]);
    }),
  );

  it.effect("omits disabledSkills for an instance with none off", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;

      const resolved = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null }),
        modelSelection: { instanceId: grokInstanceId, model: "test-model" },
      });

      assert.notProperty(resolved, "disabledSkills");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;

      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});

it.layer(
  layerWithPolicy(undefined, layerWorkspaceFoldersTest, {
    projectSettingsOverrides: {
      [projectId]: { projectInstructions: "Answer in British English." },
    },
  }),
)("RuntimePolicyV2 with project instructions", (it) => {
  it.effect("carries the project's instructions to the provider", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;

      const resolved = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null }),
        modelSelection,
      });

      assert.deepEqual(resolved.project, {
        instructions: "Answer in British English.",
        contextDirectory: null,
        contextEntries: [],
      });
    }),
  );
});

const collegeId = ProjectId.make("project:college");
const co510Id = ProjectId.make("project:co510");
const assignment2Id = ProjectId.make("project:assignment-2");
const co520Id = ProjectId.make("project:co520");

const shellOf = (
  id: ProjectId,
  title: string,
  parentProjectId: ProjectId | null,
): OrchestrationProjectShell => ({
  id,
  title,
  workspaceRoot: `/projects/${id}`,
  defaultModelSelection: null,
  scripts: [],
  archivedAt: null,
  parentProjectId,
  createdAt: "2026-06-21T00:00:00.000Z",
  updatedAt: "2026-06-21T00:00:00.000Z",
});

const collegeShells = [
  shellOf(collegeId, "College", null),
  shellOf(co510Id, "CO510", collegeId),
  shellOf(assignment2Id, "Assignment 2", co510Id),
  shellOf(co520Id, "CO520", collegeId),
];

const layerCollege = (instructions: Record<ProjectId, string>) =>
  layerWithPolicy(
    undefined,
    layerWorkspaceFoldersTest,
    {
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(instructions).map(([id, projectInstructions]) => [
          ProjectId.make(id),
          { projectInstructions },
        ]),
      ),
    },
    Effect.succeed(collegeShells),
  ).pipe(Layer.provideMerge(layerServerConfigTest));

const resolveIn = (threadProjectId: ProjectId, worktreePath: string | null = null) =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;

    return yield* policy.resolve({
      thread: makeThread({
        now: yield* DateTime.now,
        worktreePath,
        projectId: threadProjectId,
      }),
      modelSelection,
    });
  });

it.layer(
  layerCollege({
    [collegeId]: "College rules.",
    [co510Id]: "CO510 rules.",
    [assignment2Id]: "Assignment 2 rules.",
    [co520Id]: "CO520 rules.",
  }),
)("RuntimePolicyV2 in a project inside other projects", (it) => {
  it.effect(
    "gives the instructions and context of every project it sits inside, outermost first",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* ProjectContext.addText({
          projectId: collegeId,
          title: "handbook",
          contents: "Late work loses 10% a day.",
        });

        const resolved = yield* resolveIn(assignment2Id);
        const text = buildProjectInstructions(resolved);

        const order = [
          "From College:",
          "From College / CO510:",
          "From College / CO510 / Assignment 2:",
        ].map((heading) => text.indexOf(heading));

        assert.isAbove(order[0]!, -1);
        assert.deepEqual(
          order,
          order.toSorted((a, b) => a - b),
        );
        assert.include(text, "From College / CO510:\nCO510 rules.");
        assert.include(text, `From College:\nThey are in ${directory}.\n- handbook.md`);
        assert.include(resolved.workspace?.extraRoots ?? [], directory);
      }),
  );

  it.effect("gives a project nothing from the projects inside it", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveIn(collegeId);

      assert.equal(resolved.project?.instructions, "College rules.");
      assert.notInclude(buildProjectInstructions(resolved), "CO510");
    }),
  );

  it.effect("gives a project nothing from its siblings", () =>
    Effect.gen(function* () {
      const text = buildProjectInstructions(yield* resolveIn(co520Id));

      assert.include(text, "From College:\nCollege rules.");
      assert.include(text, "From College / CO520:\nCO520 rules.");
      assert.notInclude(text, "CO510");
    }),
  );
});

it.layer(layerCollege({}))("RuntimePolicyV2 inside projects that link the same folder", (it) => {
  it.effect("grants the shared folder once", () =>
    Effect.gen(function* () {
      for (const linking of [collegeId, co510Id]) {
        yield* ProjectContext.linkFolder({ projectId: linking, path: process.cwd() });
      }

      const resolved = yield* resolveIn(assignment2Id, "/work/assignment-2");
      const roots = resolved.workspace?.extraRoots ?? [];

      assert.deepEqual(resolved.workspace?.folders, []);
      assert.equal(roots.filter((root) => root === process.cwd()).length, 1);
      assert.equal(new Set(roots).size, roots.length);
    }),
  );
});

it.layer(
  layerWithPolicy(
    undefined,
    layerWorkspaceFoldersTest,
    { projectSettingsOverrides: { [projectId]: { projectInstructions: "Own rules." } } },
    Effect.fail(
      new ProjectStore.ProjectStoreV2Error({ operation: "listShells", cause: "offline" }),
    ),
  ).pipe(Layer.provideMerge(layerServerConfigTest)),
)("RuntimePolicyV2 when the project list can't be read", (it) => {
  it.effect("still gives the project's own instructions", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveIn(projectId);

      assert.deepEqual(resolved.project, {
        instructions: "Own rules.",
        contextDirectory: null,
        contextEntries: [],
      });
    }),
  );
});

it.layer(layerCollege({ [co520Id]: "CO520 rules." }))(
  "RuntimePolicyV2 inside a project that sets nothing",
  (it) => {
    it.effect("gives the same context as a project that sits inside nothing", () =>
      Effect.gen(function* () {
        const resolved = yield* resolveIn(co520Id);

        assert.deepEqual(resolved.project, {
          instructions: "CO520 rules.",
          contextDirectory: null,
          contextEntries: [],
        });
      }),
    );
  },
);
