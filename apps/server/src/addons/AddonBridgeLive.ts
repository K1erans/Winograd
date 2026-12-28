// The app as add-ons see it, read from orchestration. Nothing here hands add-on code a service.
import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  isListedThreadLineage,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";

import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import type { ShellSnapshotOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  AddonBridge,
  AddonBridgeError,
  type AddonEvent,
  type AddonProject,
  type AddonThread,
} from "./AddonBridge.ts";

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);

const iso = (value: DateTime.Utc | null | undefined) =>
  value === null || value === undefined ? null : DateTime.formatIso(value);

const statusOf = (status: OrchestrationV2ThreadShell["status"]): AddonThread["status"] => {
  switch (status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "failed":
      return "error";
    default:
      return "idle";
  }
};

/** turnCount is the ordinal of the thread's latest run: one indexed read beside the shell. */
const toAddonThread = (
  shell: OrchestrationV2ThreadShell,
  extra: { readonly projectName: string | null; readonly turnCount: number },
): AddonThread => {
  const activity = [shell.latestRunCompletedAt, shell.latestRunStartedAt, shell.latestUserMessageAt]
    .flatMap((value) => (value === null || value === undefined ? [] : [value]))
    .reduce<DateTime.Utc | null>(
      (latest, value) =>
        latest === null || DateTime.isGreaterThan(value, latest) ? value : latest,
      null,
    );

  return {
    id: shell.id,
    title: shell.title,
    projectId: shell.projectId,
    projectName: extra.projectName,
    branch: shell.branch,
    worktreePath: shell.worktreePath,
    status: statusOf(shell.status),
    settled:
      shell.settledOverride === "settled" ||
      (shell.settledAt !== null && shell.settledOverride !== "active"),
    archived: shell.archivedAt !== null,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
    lastActivityAt: iso(activity),
    turnCount: extra.turnCount,
  };
};

const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled"]);
const FINISHED_MEMORY = 512;

/**
 * The curated events, from the orchestration's domain events. Run and worktree changes are
 * told apart by remembering what this subscription has seen; a thread first seen after
 * startup reports no worktree.created for the worktree it already had.
 */
export const toAddonEvents = (
  events: Stream.Stream<OrchestrationV2DomainEvent>,
  getThread: (id: string) => Effect.Effect<AddonThread | undefined>,
): Stream.Stream<AddonEvent> =>
  Stream.unwrap(
    Effect.sync(() => {
      const started = new Set<string>();
      const finished = new Set<string>();
      const worktrees = new Map<string, string | null>();

      const finish = (runId: string) => {
        started.delete(runId);
        finished.add(runId);

        if (finished.size > FINISHED_MEMORY) {
          const oldest = finished.values().next();

          if (!oldest.done) finished.delete(oldest.value);
        }
      };

      const withThread = <A>(threadId: string, build: (thread: AddonThread) => A) =>
        getThread(threadId).pipe(Effect.map((thread) => (thread ? [build(thread)] : [])));

      const map = (event: OrchestrationV2DomainEvent): Effect.Effect<ReadonlyArray<AddonEvent>> => {
        if (event.type === "run.created" || event.type === "run.updated") {
          const run = event.payload;

          if (TERMINAL.has(run.status)) {
            if (finished.has(run.id)) return Effect.succeed([]);
            finish(run.id);

            const status: "completed" | "failed" | "interrupted" =
              run.status === "completed" || run.status === "failed" ? run.status : "interrupted";

            return withThread(event.threadId, (thread) => ({
              kind: "turn.completed" as const,
              thread,
              turnId: run.id,
              status,
            }));
          }

          if ((run.status === "starting" || run.status === "running") && !started.has(run.id)) {
            started.add(run.id);

            return withThread(event.threadId, (thread) => ({
              kind: "turn.started" as const,
              thread,
              turnId: run.id,
            }));
          }

          return Effect.succeed([]);
        }

        if (!event.type.startsWith("thread.") || !("worktreePath" in event.payload)) {
          return Effect.succeed([]);
        }

        const { worktreePath, branch } = event.payload;
        const known = worktrees.has(event.threadId);
        const previous = worktrees.get(event.threadId) ?? null;
        worktrees.set(event.threadId, worktreePath);

        const created = event.type === "thread.created";

        const worktreeCreated =
          worktreePath !== null && (created || (known && previous !== worktreePath));

        if (!created && !worktreeCreated && event.type !== "thread.settled") {
          return Effect.succeed([]);
        }

        return getThread(event.threadId).pipe(
          Effect.map((thread) => {
            const out: Array<AddonEvent> = [];

            if (created && thread) out.push({ kind: "thread.created", thread });

            if (event.type === "thread.settled" && thread) {
              out.push({ kind: "thread.settled", thread });
            }

            if (worktreeCreated) {
              out.push({
                kind: "worktree.created",
                thread: thread ?? null,
                path: worktreePath,
                branch,
              });
            }

            return out;
          }),
        );
      };

      return events.pipe(Stream.mapEffect(map), Stream.flattenIterable);
    }),
  );

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const diffs = yield* CheckpointDiffQuery.CheckpointDiffQuery;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;

  const turnCountOf = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["runs"], { latestRunLimit: 1 }).pipe(
      Effect.map(({ runs }) => runs.reduce((max, run) => Math.max(max, run.ordinal), 0)),
      Effect.orElseSucceed(() => 0),
    );

  const projectNameOf = (projectId: ProjectId) =>
    projects.get(projectId).pipe(
      Effect.map(Option.match({ onNone: () => null, onSome: (row) => row.title })),
      Effect.orElseSucceed(() => null),
    );

  const fromShell = (shell: OrchestrationV2ThreadShell, projectName?: string | null) =>
    Effect.all({
      projectName:
        projectName === undefined ? projectNameOf(shell.projectId) : Effect.succeed(projectName),
      turnCount: turnCountOf(shell.id),
    }).pipe(Effect.map((extra) => toAddonThread(shell, extra)));

  const shellOf = (id: string) =>
    Option.match(decodeThreadId(id), {
      onNone: () => Effect.succeed(null),
      onSome: (threadId) => threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
    });

  const getThread: AddonBridge["Service"]["getThread"] = Effect.fn("AddonBridge.getThread")(
    function* (id) {
      const shell = yield* shellOf(id);

      return shell === null ? undefined : yield* fromShell(shell);
    },
  );

  const listThreads: AddonBridge["Service"]["listThreads"] = Effect.fn("AddonBridge.listThreads")(
    function* (filter) {
      const projectId =
        filter?.projectId === undefined ? undefined : decodeProjectId(filter.projectId);

      if (projectId !== undefined && Option.isNone(projectId)) return [];

      const options: Types.Mutable<ShellSnapshotOptions> = { location: "active" };

      if (projectId !== undefined) options.projectId = projectId.value;

      if (filter?.activeOnly === true) options.unsettledOnly = true;

      const snapshot = yield* threads.readShellSnapshot(options).pipe(
        Effect.flatten,
        Effect.orElseSucceed(() => undefined),
      );

      if (snapshot === undefined) return [];
      const shells = snapshot.threads.filter((shell) => isListedThreadLineage(shell.lineage));

      const names = new Map(
        (yield* projects
          .list({ projectIds: [...new Set(shells.map((shell) => shell.projectId))] })
          .pipe(Effect.orElseSucceed(() => []))).map((row) => [row.projectId, row.title]),
      );

      return yield* Effect.forEach(
        shells,
        (shell) => fromShell(shell, names.get(shell.projectId) ?? null),
        { concurrency: 8 },
      );
    },
  );

  // Only events that can change what an AddonThread shows.
  const touchesThread = (event: OrchestrationV2DomainEvent) =>
    event.type.startsWith("thread.") ||
    event.type === "run.created" ||
    event.type === "run.updated";

  const domainEvents = threads.streamDomainEvents.pipe(
    Stream.retry(Schedule.spaced("1 second")),
    Stream.catchCause(() => Stream.empty),
  );

  const watchThread: AddonBridge["Service"]["watchThread"] = (id) =>
    Stream.concat(
      Stream.make(undefined),
      domainEvents.pipe(Stream.filter((event) => event.threadId === id && touchesThread(event))),
    ).pipe(
      Stream.mapEffect(() => getThread(id)),
      Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
    );

  const getDiff: AddonBridge["Service"]["getDiff"] = Effect.fn("AddonBridge.getDiff")(
    function* (threadId) {
      const notFound = new AddonBridgeError({ operation: "getDiff", reason: "not-found" });

      const id = yield* Effect.fromOption(decodeThreadId(threadId)).pipe(
        Effect.mapError(() => notFound),
      );

      if ((yield* threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null))) === null) {
        return yield* notFound;
      }

      const read = (toTurnCount: number) => diffs.getFullThreadDiff({ threadId: id, toTurnCount });

      // The latest run may have no checkpoint yet; the diff then runs to the last one that has.
      const result = yield* read(yield* turnCountOf(id)).pipe(
        Effect.catchTags({
          CheckpointTurnRangeUnavailableError: (error) => read(error.availableTurnCount),
        }),
        Effect.mapError(
          (cause) => new AddonBridgeError({ operation: "getDiff", reason: "failed", cause }),
        ),
      );

      return result.diff;
    },
  );

  const sendMessage: AddonBridge["Service"]["sendMessage"] = Effect.fn("AddonBridge.sendMessage")(
    function* (threadId, text) {
      const shell = yield* shellOf(threadId);

      if (shell === null) {
        return yield* new AddonBridgeError({ operation: "sendMessage", reason: "not-found" });
      }

      const id = `addon:${yield* random.uuidV4()}`;

      yield* threads
        .sendToThread({
          projectId: shell.projectId,
          threadId: shell.id,
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          text,
          attachments: [],
          mode: "queue",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AddonBridgeError({
                operation: "sendMessage",
                reason: Predicate.isTagged(cause, "ThreadManagementThreadNotFoundError")
                  ? "not-found"
                  : "failed",
                cause,
              }),
          ),
        );
    },
  );

  const launch: AddonBridge["Service"]["launch"] = Effect.fn("AddonBridge.launch")(
    function* (input) {
      const notFound = new AddonBridgeError({ operation: "launch", reason: "not-found" });

      const projectId = yield* Effect.fromOption(decodeProjectId(input.projectId)).pipe(
        Effect.mapError(() => notFound),
      );

      const project = yield* projects.get(projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );

      if (project === undefined) return yield* notFound;

      const current = yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) => new AddonBridgeError({ operation: "launch", reason: "failed", cause }),
        ),
      );

      const resolved = resolveProjectSettings(current, projectId).settings;
      const id = `addon:${yield* random.uuidV4()}`;

      const launchInput: Types.Mutable<ThreadLaunch.ThreadLaunchInput> = {
        commandId: CommandId.make(id),
        projectId,
        title: input.title ?? "New thread",
        modelSelection: resolved.defaultModelSelection ?? {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_MODEL,
        },
        runtimeMode: resolved.defaultRuntimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId: MessageId.make(id), text: input.prompt, attachments: [] },
        createdBy: "system",
        creationSource: "server",
      };

      if (input.title !== undefined) launchInput.titleRenamed = true;

      const launched = yield* launches
        .launch(launchInput)
        .pipe(
          Effect.mapError(
            (cause) => new AddonBridgeError({ operation: "launch", reason: "failed", cause }),
          ),
        );

      return { threadId: launched.threadId };
    },
  );

  const toProject = (row: ProjectStore.ProjectRow): AddonProject => ({
    id: row.projectId,
    name: row.title,
    path: row.workspaceRoot,
  });

  const listProjects: AddonBridge["Service"]["listProjects"] = projects.list().pipe(
    Effect.map((rows) => rows.filter((row) => row.archivedAt === null).map(toProject)),
    Effect.orElseSucceed(() => []),
  );

  const getProject: AddonBridge["Service"]["getProject"] = (id) =>
    Option.match(decodeProjectId(id), {
      onNone: () => Effect.undefined,
      onSome: (projectId) =>
        projects.get(projectId).pipe(
          Effect.map(Option.match({ onNone: () => undefined, onSome: toProject })),
          Effect.orElseSucceed(() => undefined),
        ),
    });

  return AddonBridge.of({
    getThread,
    listThreads,
    watchThread,
    events: toAddonEvents(domainEvents, getThread),
    getDiff,
    sendMessage,
    launch,
    listProjects,
    getProject,
  });
});

export const layer = Layer.effect(AddonBridge, make);
