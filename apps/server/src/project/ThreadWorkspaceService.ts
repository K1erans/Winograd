import { CommandId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ThreadWorkspaceDestination } from "@t3tools/contracts/rpc";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import {
  OrchestratorDispatchError,
  threadHasUnfinishedWork,
  UNFINISHED_WORK_RECORD_FILTER,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";

export class ThreadWorkspaceError extends Schema.TaggedError<ThreadWorkspaceError>()(
  "ThreadWorkspaceError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const DESTINATION_UNAVAILABLE = "The destination project is unavailable.";
const SIDE_CHAT_PROJECT_MOVE = "Side chats cannot change projects.";

// Project refusals and the orchestrator's own string rejections are written for users;
// wrapped lower-level failures are not.
const isProjectInvalid = Schema.is(ProjectService.ProjectInvalidError);
const isDispatchError = Schema.is(OrchestratorDispatchError);

const workspaceFailure = (fallback: string) => (cause: unknown) =>
  new ThreadWorkspaceError({
    reason: isProjectInvalid(cause)
      ? cause.detail
      : isDispatchError(cause) && Predicate.isString(cause.cause)
        ? (userFacingDispatchErrorMessage(cause.cause) ?? fallback)
        : fallback,
    cause,
  });

export class ThreadWorkspaceService extends Context.Service<
  ThreadWorkspaceService,
  {
    readonly moveWorkspace: (input: {
      readonly threadId: ThreadId;
      readonly target: ThreadWorkspaceDestination;
    }) => Effect.Effect<
      { readonly projectId: ProjectId; readonly cwd: string },
      ThreadWorkspaceError
    >;
    /** Why `moveWorkspace` would refuse to move the thread right now, or null when it can move. */
    readonly moveRefusal: (threadId: ThreadId) => Effect.Effect<string | null>;
    /**
     * Moves a thread back to Chats, into `folder` when it is still a directory (`restored`), else
     * into a new Chats folder. Refuses what `moveWorkspace` refuses.
     */
    readonly returnToChats: (input: {
      readonly threadId: ThreadId;
      readonly folder: string | null;
    }) => Effect.Effect<
      { readonly projectId: ProjectId; readonly cwd: string; readonly restored: boolean },
      ThreadWorkspaceError
    >;
    /**
     * Turns a Chats thread's folder into a project named `title` (default: the thread's title),
     * in place, and moves the other threads in that folder with it, except side chats.
     * Re-running finishes a partial move. A chat still under the legacy `scratch` root is refused until a later
     * start's chats-folder migration moves it.
     */
    readonly promote: (input: {
      readonly threadId: ThreadId;
      readonly title?: string;
      readonly parentProjectId?: ProjectId;
    }) => Effect.Effect<{ readonly projectId: ProjectId }, ThreadWorkspaceError>;
  }
>()("wino/project/ThreadWorkspaceService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const random = yield* SecureRandom.SecureRandom;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;

  const realPath = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));

  const fail = (reason: string) => (cause: unknown) => new ThreadWorkspaceError({ reason, cause });

  const promote: ThreadWorkspaceService["Service"]["promote"] = Effect.fn(
    "ThreadWorkspaceService.promote",
  )(function* (input) {
    const thread = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(fail("Could not read the thread.")),
      Effect.filterOrFail(
        (shell) => shell !== null,
        () => new ThreadWorkspaceError({ reason: "Thread not found." }),
      ),
    );
    if (thread.lineage.sideChat) {
      return yield* new ThreadWorkspaceError({ reason: SIDE_CHAT_PROJECT_MOVE });
    }
    const project = yield* projects
      .getById(thread.projectId)
      .pipe(Effect.mapError(fail("Could not read the thread's project.")));

    const folder = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const scratchRoot = Option.getOrUndefined(yield* managedFolders.scratchRoot);
    const isScratch = yield* managedFolders.isScratchProject(thread.projectId);

    // A thread already rooted at its folder is a partial earlier promotion; finish it.
    const alreadyPromoted =
      Option.isSome(project) && project.value.workspaceRoot === folder && !isScratch;

    if (
      isScratch &&
      folder !== undefined &&
      (yield* realPath(path.dirname(folder))) ===
        (yield* realPath(ManagedProjectFolders.legacyScratchFolderRoot(config.baseDir, path)))
    ) {
      return yield* new ThreadWorkspaceError({
        reason:
          "This chat's folder hasn't moved to Chats yet. Restart Winograd to finish moving it, then try again.",
      });
    }

    if (
      folder === undefined ||
      scratchRoot === undefined ||
      (yield* realPath(path.dirname(folder))) !== (yield* realPath(scratchRoot)) ||
      !(isScratch || alreadyPromoted)
    ) {
      return yield* new ThreadWorkspaceError({
        reason: "Only a Chats thread with its own folder can become a project.",
      });
    }

    const snapshot = yield* Effect.flatten(
      threads.readShellSnapshot({ worktreePath: folder }),
    ).pipe(Effect.mapError(fail("Could not read the threads in this folder.")));

    const moveSet = new Map<ThreadId, OrchestrationV2ThreadShell>();

    if (isScratch) moveSet.set(thread.id, thread);

    for (const candidate of [...snapshot.threads, ...snapshot.archivedThreads]) {
      if (candidate.lineage.sideChat) continue;
      if (yield* managedFolders.isScratchProject(candidate.projectId)) {
        moveSet.set(candidate.id, candidate);
      }
    }

    for (const candidate of moveSet.values()) {
      const records = yield* threads
        .getThreadRecords(candidate.id, ["runs", "runtimeRequests"], UNFINISHED_WORK_RECORD_FILTER)
        .pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));

      if (threadHasUnfinishedWork(records)) {
        return yield* new ThreadWorkspaceError({
          reason: `"${candidate.title}" is still working. Finish or stop it first.`,
        });
      }
    }

    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const projectId = yield* createProject(
          input.title ?? thread.title,
          folder,
          input.parentProjectId,
        );

        yield* scheduledTasks
          .moveThreadTasks({ threadIds: [...moveSet.keys()], projectId })
          .pipe(Effect.mapError(fail("Could not move the thread's scheduled tasks.")));

        for (const candidate of moveSet.values()) {
          const commandId = CommandId.make(`scratch-promotion:${yield* randomId}`);
          yield* threads
            .dispatch({
              type: "thread.project.adopt-folder",
              commandId,
              threadId: candidate.id,
              projectId,
            })
            .pipe(Effect.mapError(fail(`Could not move "${candidate.title}". Try again.`)));
        }

        return { projectId };
      }),
    );
  });

  const randomId = random.uuidV4();

  // bootstrap returns the project that already owns the folder, so retries reuse it.
  const createProject = Effect.fn("ThreadWorkspaceService.createProject")(function* (
    title: string,
    workspaceRoot: string,
    parentProjectId: ProjectId | undefined,
  ) {
    const id = yield* randomId;

    const input = {
      commandId: CommandId.make(`scratch-promotion-project:${id}`),
      projectId: ProjectId.make(id),
      title,
      workspaceRoot,
    };

    const projectId = yield* projects
      .bootstrap(parentProjectId === undefined ? input : { ...input, parentProjectId })
      .pipe(
        Effect.map(({ project }) => project.id),
        // bootstrap reads before locking; racing creates return the winner in a conflict.
        Effect.catchTags({
          ProjectConflictError: (conflict) => Effect.succeed(conflict.conflictingProjectId),
        }),
        Effect.mapError(workspaceFailure("Could not create the project.")),
      );

    if (parentProjectId === undefined) return projectId;

    // A reused project made without a parent takes this one; one with a parent keeps its own.
    const reused = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(workspaceFailure("Could not read the project.")));

    if (Option.exists(reused, (project) => project.parentProjectId == null)) {
      yield* projects
        .update({
          commandId: CommandId.make(`scratch-promotion-parent:${id}`),
          projectId,
          parentProjectId,
        })
        .pipe(Effect.mapError(workspaceFailure("Could not put the project inside its parent.")));
    }

    return projectId;
  });

  const moves = yield* KeyedLock.make<ThreadId>();

  const movableThread = Effect.fn("ThreadWorkspaceService.movableThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(fail("Could not read the thread.")));

    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
      return yield* new ThreadWorkspaceError({ reason: "Thread is unavailable." });
    }

    if (
      thread.lineage.relationshipToParent === "subagent" ||
      thread.handoff?.state === "pending" ||
      thread.handoff?.state === "departing" ||
      thread.handoff?.state === "departed"
    ) {
      return yield* new ThreadWorkspaceError({
        reason: "This thread cannot change workspace.",
      });
    }

    const blocker = yield* threads
      .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
        turnItemTypes: [],
      })
      .pipe(
        Effect.flatMap(threads.getWorkspaceMoveBlocker),
        Effect.mapError(fail("Could not read the thread's activity.")),
      );

    if (blocker !== null) {
      return yield* new ThreadWorkspaceError({
        reason:
          blocker === "unfinished-work"
            ? "Finish or stop the thread's current work before moving it."
            : "This thread is still saving a checkpoint. Try again after it finishes.",
      });
    }

    return thread;
  });

  const destinationProject = Effect.fn("ThreadWorkspaceService.destinationProject")(function* (
    projectId: ProjectId,
  ) {
    const project = Option.getOrUndefined(
      yield* projects.getById(projectId).pipe(Effect.mapError(fail("Could not read the project."))),
    );

    if (project === undefined || project.archivedAt != null) {
      return yield* new ThreadWorkspaceError({ reason: DESTINATION_UNAVAILABLE });
    }

    return project;
  });

  const scratchProjectId = managedFolders.ensureScratchProject.pipe(
    Effect.map((scratch) => scratch.projectId),
    Effect.mapError(fail("Could not open Chats.")),
  );

  const isDirectory = (folder: string) =>
    fileSystem.stat(folder).pipe(
      Effect.map((stat) => stat.type === "Directory"),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
      Effect.mapError(fail(`Could not check the thread's folder: ${folder}`)),
    );

  const newChatsFolder = (thread: OrchestrationV2ThreadShell, projectId: ProjectId) =>
    managedFolders.folderForThread({ threadId: thread.id, projectId, text: thread.title }).pipe(
      Effect.map(Option.getOrNull),
      Effect.filterOrFail(
        (folder) => folder !== null,
        () => new ThreadWorkspaceError({ reason: "Could not create a Chats folder." }),
      ),
      Effect.mapError(fail("Could not create a Chats folder.")),
    );

  const commitMove = (
    thread: OrchestrationV2ThreadShell,
    projectId: ProjectId,
    worktreePath: string | null,
  ) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const commandId = CommandId.make(`thread-workspace-move:${yield* randomId}`);
        yield* threads
          .dispatch({
            type: "thread.workspace.move",
            commandId,
            threadId: thread.id,
            projectId,
            worktreePath,
            expectedProjectId: thread.projectId,
            expectedWorktreePath: thread.worktreePath,
          })
          .pipe(Effect.mapError(workspaceFailure("Could not change the thread's workspace.")));
        yield* scheduledTasks
          .moveThreadTasks({ threadIds: [thread.id], projectId })
          .pipe(
            Effect.mapError(
              fail(
                "The thread moved, but its scheduled tasks could not be updated. Retry the move.",
              ),
            ),
          );
      }),
    );

  const moveRefusal: ThreadWorkspaceService["Service"]["moveRefusal"] = (threadId) =>
    movableThread(threadId).pipe(
      Effect.map((thread) => (thread.lineage.sideChat ? SIDE_CHAT_PROJECT_MOVE : null)),
      Effect.catchTags({ ThreadWorkspaceError: (error) => Effect.succeed(error.reason) }),
    );

  const returnToChats: ThreadWorkspaceService["Service"]["returnToChats"] = Effect.fn(
    "ThreadWorkspaceService.returnToChats",
  )(
    function* ({ threadId, folder }) {
      const thread = yield* movableThread(threadId);
      if (thread.lineage.sideChat) {
        return yield* new ThreadWorkspaceError({ reason: SIDE_CHAT_PROJECT_MOVE });
      }
      const projectId = yield* scratchProjectId;
      yield* destinationProject(projectId);
      const restored = folder !== null && (yield* isDirectory(folder));
      const worktreePath = restored ? folder : yield* newChatsFolder(thread, projectId);
      yield* commitMove(thread, projectId, worktreePath);

      return { projectId, cwd: worktreePath, restored };
    },
    (effect, input) => moves.withLock(input.threadId, effect),
  );

  const moveWorkspace: ThreadWorkspaceService["Service"]["moveWorkspace"] = Effect.fn(
    "ThreadWorkspaceService.moveWorkspace",
  )(
    function* ({ threadId, target }) {
      const thread = yield* movableThread(threadId);
      if (thread.lineage.sideChat && (target.type === "project" || target.type === "scratch")) {
        return yield* new ThreadWorkspaceError({ reason: SIDE_CHAT_PROJECT_MOVE });
      }
      const blocker = yield* threads
        .getThreadRecords(threadId, ["runs", "runtimeRequests"], UNFINISHED_WORK_RECORD_FILTER)
        .pipe(
          Effect.flatMap(threads.getWorkspaceMoveBlocker),
          Effect.mapError(fail("Could not read the thread's activity.")),
        );
      if (blocker !== null) {
        return yield* new ThreadWorkspaceError({
          reason:
            blocker === "unfinished-work"
              ? "Finish or stop the thread's current work before moving it."
              : "This thread is still saving a checkpoint. Try again after it finishes.",
        });
      }

      const projectId = yield* Match.value(target).pipe(
        Match.when({ type: "scratch" }, () => scratchProjectId),
        Match.when({ type: "project" }, (destination) => Effect.succeed(destination.projectId)),
        Match.orElse(() => Effect.succeed(thread.projectId)),
      );

      const project = yield* destinationProject(projectId);

      const isScratch = yield* managedFolders.isScratchProject(projectId);

      const directoryTarget =
        target.type === "directory" || target.type === "project-directory"
          ? {
              type: target.type,
              path: expandHomePath(target.path, yield* HostProcess.HomeDirectory),
            }
          : null;

      if (directoryTarget !== null && !path.isAbsolute(directoryTarget.path)) {
        return yield* new ThreadWorkspaceError({
          reason: "Enter an absolute path on the thread's machine.",
        });
      }

      if (directoryTarget?.type === "project-directory") {
        if (isScratch || thread.worktreePath !== null) {
          return yield* new ThreadWorkspaceError({
            reason: "This thread does not use the project directory.",
          });
        }

        // A capture can still read the project's tracked folders after its thread is archived.
        const rooted = yield* threads.getShellSnapshot({ projectId }).pipe(
          Effect.map(({ threads, archivedThreads }) =>
            [...threads, ...archivedThreads].filter(
              (candidate) =>
                candidate.worktreePath === null &&
                candidate.lineage.relationshipToParent !== "subagent",
            ),
          ),
          Effect.mapError(fail("Could not read the project's threads.")),
        );

        for (const candidate of rooted) {
          if (candidate.id === threadId) continue;

          const candidateBlocker = yield* (
            candidate.archivedAt === null
              ? threads
                  .getThreadRecords(
                    candidate.id,
                    ["runs", "runtimeRequests"],
                    UNFINISHED_WORK_RECORD_FILTER,
                  )
                  .pipe(Effect.flatMap(threads.getWorkspaceMoveBlocker))
              : threads
                  .hasUnsettledCheckpointCapture(candidate.id)
                  .pipe(Effect.map((pending) => (pending ? "checkpoint-capture" : null)))
          ).pipe(Effect.mapError(fail(`Could not read "${candidate.title}".`)));

          if (candidateBlocker !== null) {
            return yield* new ThreadWorkspaceError({
              reason:
                candidateBlocker === "unfinished-work"
                  ? `"${candidate.title}" is still working in this project. Finish or stop it first.`
                  : `"${candidate.title}" is still saving a checkpoint. Try again after it finishes.`,
            });
          }
        }

        const repaired = yield* projects
          .update({
            commandId: CommandId.make(`repair-project-directory:${yield* randomId}`),
            projectId,
            workspaceRoot: directoryTarget.path,
            expectedMissingWorkspaceRoot: project.workspaceRoot,
          })
          .pipe(Effect.mapError(workspaceFailure("Could not change the project folder.")));

        for (const candidate of rooted) {
          if (candidate.archivedAt !== null) continue;
          yield* threads
            .dispatch({
              type: "thread.workspace.move",
              commandId: CommandId.make(`repair-project-directory-session:${yield* randomId}`),
              threadId: candidate.id,
              projectId,
              worktreePath: null,
              expectedProjectId: projectId,
              expectedWorktreePath: null,
            })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("thread-workspace.repair-session-detach-failed", {
                  threadId: candidate.id,
                  cause,
                }),
              ),
            );
        }

        return { projectId, cwd: repaired.workspaceRoot };
      }

      let worktreePath: string | null = null;
      if (directoryTarget?.type === "directory") {
        worktreePath = yield* fileSystem
          .realPath(directoryTarget.path)
          .pipe(
            Effect.mapError(
              fail(`The destination directory is unavailable: ${directoryTarget.path}`),
            ),
          );
      } else if (isScratch) {
        const reusable =
          thread.projectId === projectId &&
          thread.worktreePath !== null &&
          (yield* isDirectory(thread.worktreePath));
        worktreePath =
          reusable && thread.worktreePath !== null
            ? thread.worktreePath
            : yield* newChatsFolder(thread, projectId);
      }

      yield* commitMove(thread, projectId, worktreePath);

      return { projectId, cwd: worktreePath ?? project.workspaceRoot };
    },
    (effect, input) => moves.withLock(input.threadId, effect),
  );

  return ThreadWorkspaceService.of({ promote, moveWorkspace, moveRefusal, returnToChats });
});

export const layer = Layer.effect(ThreadWorkspaceService, make);
