import {
  isRuntimeModeAbove,
  managedRuntimeModeCeilingMessage,
  ModelSelection,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  resolveDisabledSkills,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { buildProjectTree } from "@t3tools/shared/projectTree";

import * as ServerConfig from "../config.ts";
import * as ProjectContext from "../project/ProjectContext.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);

export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});

export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Api {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterV2RuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Api>()(
  "wino/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;

  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;

    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);

        return yield* base.resolve(input);
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | ServerConfig.ServerConfig
  | WorkspaceFolders.WorkspaceFolders
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const { managedPolicy } = serverSettings;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;

    const projectContextFor = Effect.fn("RuntimePolicyV2.projectContext")(function* (
      projectId: ProjectId,
    ) {
      const settings = yield* serverSettings.getSettings;

      const shells = yield* projects
        .listShells()
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not read the projects this one sits inside.", cause).pipe(
              Effect.as([]),
            ),
          ),
        );

      const tree = buildProjectTree(shells);

      // A context folder that can't be read is left out; the instructions still apply.
      const sourceOf = (sourceId: ProjectId) =>
        ProjectContext.readForAgents(sourceId).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not read a project's context.", cause).pipe(
              Effect.as({ directory: "", entries: [] }),
            ),
          ),
          Effect.map((context): ProviderAdapter.ProviderAdapterV2ProjectContext => ({
            instructions: resolveProjectSettings(settings, sourceId).settings.projectInstructions,
            contextDirectory: context.entries.length === 0 ? null : context.directory,
            contextEntries: context.entries.map(({ name, kind, target }) =>
              target === undefined ? { name, kind } : { name, kind, target },
            ),
          })),
        );

      const contributes = (source: ProviderAdapter.ProviderAdapterV2ProjectContext) =>
        source.instructions !== "" || source.contextDirectory !== null;

      const [own, inherited] = yield* Effect.all(
        [
          sourceOf(projectId),
          Effect.forEach(
            tree.ancestors(projectId),
            (ancestor) =>
              sourceOf(ancestor.id).pipe(
                Effect.map((source) => ({ ...source, pathLabel: tree.pathLabel(ancestor.id) })),
              ),
            { concurrency: "unbounded" },
          ),
        ],
        { concurrency: "unbounded" },
      );

      const contributing = inherited.filter(contributes);

      if (contributing.length > 0) {
        return { ...own, pathLabel: tree.pathLabel(projectId), inherited: contributing };
      }

      return contributes(own) ? own : undefined;
    });

    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);

        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;

        const cwd =
          input.thread.worktreePath ??
          (yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          ));

        // The turn can still run in its own cwd, as a single-folder thread does.
        const workspace = yield* workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );

        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(
            (cause) =>
              new RuntimePolicyResolveError({
                projectId: input.thread.projectId,
                providerInstanceId: input.modelSelection.instanceId,
                cause,
              }),
          ),
        );

        const disabledSkills = resolveDisabledSkills(
          settings,
          input.thread.projectId,
          input.modelSelection.instanceId,
        );

        const policy: Types.Mutable<ProviderAdapter.ProviderAdapterV2RuntimePolicy> = {
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
        };

        if (maxRuntimeMode !== undefined) policy.maxRuntimeMode = maxRuntimeMode;

        if (disabledSkills.length > 0) policy.disabledSkills = disabledSkills;

        const project = yield* projectContextFor(input.thread.projectId).pipe(
          Effect.provideService(ServerConfig.ServerConfig, serverConfig),
          Effect.catch((cause) =>
            Effect.logWarning("Could not read the project's instructions and context.", cause).pipe(
              Effect.as(undefined),
            ),
          ),
        );

        const contextRoots = [
          ...new Set(
            project === undefined
              ? []
              : [...(project.inherited ?? []), project].flatMap((source) =>
                  source.contextDirectory === null
                    ? []
                    : [
                        source.contextDirectory,
                        ...source.contextEntries.flatMap((entry) =>
                          entry.target === undefined ? [] : [entry.target],
                        ),
                      ],
                ),
          ),
        ];

        if (workspace !== undefined && workspace.folders.length > 0) {
          policy.workspace =
            contextRoots.length === 0
              ? workspace
              : {
                  ...workspace,
                  extraRoots: [...new Set([...workspace.extraRoots, ...contextRoots])],
                };
        } else if (contextRoots.length > 0) {
          // No folder list to show; the roots only grant sandboxed providers access to the context.
          policy.workspace = { folders: [], extraRoots: contextRoots };
        }

        if (project !== undefined) policy.project = project;

        return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make(policy);
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;

      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) => {
              const overridden: Types.Mutable<ProviderAdapter.ProviderAdapterV2RuntimePolicy> & {
                reasoningEffort?: string;
              } = { ...policy };

              if (override.cwd !== undefined) overridden.cwd = override.cwd;

              if (override.approvalPolicy !== undefined) {
                overridden.approvalPolicy = override.approvalPolicy;
              }

              if (override.sandboxPolicy !== undefined) {
                overridden.sandboxPolicy = override.sandboxPolicy;
              }

              if (override.reasoningEffort !== undefined) {
                overridden.reasoningEffort = override.reasoningEffort;
              }

              return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make(overridden);
            }),
          ),
      } satisfies RuntimePolicyV2Api;
    }),
  );
}
