import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectService from "./ProjectService.ts";

interface Skipped {
  readonly folder: string;
  readonly reason: string;
}

export interface ChatsFolderMigrationReport {
  readonly moved: number;
  readonly repointed: number;
  readonly skipped: ReadonlyArray<Skipped>;
  readonly legacyRootRemoved: boolean;
}

/**
 * Moves chats from `<baseDir>/scratch` to `<baseDir>/chats` once per server start, before any
 * provider or client can touch them. Every step is read from disk and projections, so a rerun
 * finishes what an interrupted one started; a folder it cannot move safely waits for a later start.
 */
export class ChatsFolderMigration extends Context.Service<
  ChatsFolderMigration,
  { readonly run: Effect.Effect<ChatsFolderMigrationReport> }
>()("wino/project/ChatsFolderMigration") {}

const LEGACY_PROJECT_TITLE = "No project";

const NOTHING_DONE: ChatsFolderMigrationReport = {
  moved: 0,
  repointed: 0,
  skipped: [],
  legacyRootRemoved: false,
};

interface Candidate {
  readonly threadId: ThreadId;
  /** As stored, for the compare-and-set. */
  readonly worktreePath: string;
}

const reasonOf = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);

  return error instanceof Error ? error.message : String(error);
};

const sum = (
  results: ReadonlyArray<ChatsFolderMigrationReport>,
  legacyRootRemoved: boolean,
): ChatsFolderMigrationReport => ({
  moved: results.reduce((total, result) => total + result.moved, 0),
  repointed: results.reduce((total, result) => total + result.repointed, 0),
  skipped: results.flatMap((result) => result.skipped),
  legacyRootRemoved,
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const projects = yield* ProjectService.ProjectService;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const legacyRoot = ManagedProjectFolders.legacyScratchFolderRoot(config.baseDir, path);
  const chatsRoot = ManagedProjectFolders.chatsFolderRoot(config.baseDir, path);

  const folderKey = (folder: string) => normalizeProjectPathForComparison(path.resolve(folder));
  const commandId = random.uuidV4().pipe(Effect.map((id) => CommandId.make(`chats-folder:${id}`)));

  const skip = (folder: string, reason: string) =>
    Effect.logWarning("Left a chat folder in place", { folder, reason }).pipe(
      Effect.as<ChatsFolderMigrationReport>({ ...NOTHING_DONE, skipped: [{ folder, reason }] }),
    );

  /** Any failure but interruption becomes a skipped `folder`, which a later start retries. */
  const skipOnFailure =
    (folder: string) =>
    <E, R>(effect: Effect.Effect<ChatsFolderMigrationReport, E, R>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause) ? Effect.interrupt : skip(folder, reasonOf(cause)),
        ),
      );

  const isSymlink = (target: string) =>
    fileSystem.readLink(target).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  // Never a file or a link, and never anything with content.
  const removeEmptyDirectory = Effect.fn("ChatsFolderMigration.removeEmptyDirectory")(
    function* (directory: string) {
      if (yield* isSymlink(directory)) return false;

      if ((yield* fileSystem.stat(directory)).type !== "Directory") return false;

      if ((yield* fileSystem.readDirectory(directory)).length > 0) return false;
      yield* fileSystem.remove(directory);

      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const blockerOf = Effect.fn("ChatsFolderMigration.blockerOf")(function* (candidate: Candidate) {
    const records = yield* threads.getThreadRecords(
      candidate.threadId,
      ["runs", "runtimeRequests"],
      { turnItemTypes: [] },
    );

    const handoff = records.thread.handoff?.state;

    if (handoff === "pending" || handoff === "departing") {
      return `Thread ${candidate.threadId} is moving to another machine.`;
    }

    const blocker = yield* threads.getWorkspaceMoveBlocker(records);

    if (blocker === "unfinished-work") return `Thread ${candidate.threadId} has unfinished work.`;

    if (blocker === "checkpoint-capture") {
      return `Thread ${candidate.threadId} is still saving a checkpoint.`;
    }

    return null;
  });

  const firstBlocker = Effect.fn("ChatsFolderMigration.firstBlocker")(function* (
    group: ReadonlyArray<Candidate>,
  ) {
    for (const candidate of group) {
      const blocker = yield* blockerOf(candidate);

      if (blocker !== null) return blocker;
    }

    return null;
  });

  // Compare-and-set on the old path, so a rerun cannot repoint a thread that has moved since.
  const repoint = Effect.fn("ChatsFolderMigration.repoint")(function* (
    candidate: Candidate,
    from: string,
    to: string,
  ) {
    const dispatched = yield* Effect.exit(
      threads.dispatch({
        type: "thread.metadata.update",
        commandId: yield* commandId,
        threadId: candidate.threadId,
        worktreePath: to,
        expectedWorktreePath: candidate.worktreePath,
      }),
    );

    if (Exit.isSuccess(dispatched)) return { ...NOTHING_DONE, repointed: 1 };

    // A thread already at the new path is done; anything else retries next start.
    if ((yield* threads.getThreadShell(candidate.threadId))?.worktreePath === to) {
      return NOTHING_DONE;
    }

    return yield* skip(
      from,
      `Could not repoint thread ${candidate.threadId}: ${reasonOf(dispatched.cause)}`,
    );
  });

  const repointAll = (group: ReadonlyArray<Candidate>, from: string, to: string) =>
    Effect.forEach(group, (candidate) => repoint(candidate, from, to)).pipe(
      Effect.map((results) => sum(results, false)),
    );

  const migrateFolder = Effect.fn("ChatsFolderMigration.migrateFolder")(function* (
    from: string,
    group: ReadonlyArray<Candidate>,
  ) {
    const to = path.join(chatsRoot, path.basename(from));
    const blocker = yield* firstBlocker(group);

    if (blocker !== null) return yield* skip(from, blocker);

    const [fromExists, toExists] = yield* Effect.all([
      fileSystem.exists(from),
      fileSystem.exists(to),
    ]);

    if (!fromExists && !toExists) return yield* skip(from, "The folder is missing.");

    // An empty old folder next to the moved one was recreated after a failed repoint.
    if (fromExists && toExists && !(yield* removeEmptyDirectory(from))) {
      return yield* skip(from, `${to} already exists.`);
    }

    if (fromExists && !toExists) {
      const renamed = yield* Effect.exit(fileSystem.rename(from, to));

      if (Exit.isFailure(renamed)) {
        return yield* skip(from, `Could not move the folder: ${reasonOf(renamed.cause)}`);
      }
    }

    const repointed = yield* repointAll(group, from, to);

    return { ...repointed, moved: fromExists && !toExists ? 1 : 0 };
  });

  const migrateRootThreads = Effect.fn("ChatsFolderMigration.migrateRootThreads")(function* (
    group: ReadonlyArray<Candidate>,
  ) {
    const blocker = yield* firstBlocker(group);

    if (blocker !== null) return yield* skip(legacyRoot, blocker);

    return yield* repointAll(group, legacyRoot, chatsRoot);
  });

  const migrate = Effect.gen(function* () {
    // A symlinked legacy root may have its project registered at the link or at its target.
    const legacyRoots = [legacyRoot];
    const target = yield* fileSystem.realPath(legacyRoot).pipe(Effect.option);

    if (Option.isSome(target) && folderKey(target.value) !== folderKey(legacyRoot)) {
      legacyRoots.push(target.value);
    }

    const legacyKeys = new Set(legacyRoots.map(folderKey));
    const isLegacyRoot = (folder: string) => legacyKeys.has(folderKey(folder));

    const legacyProject = Option.firstSomeOf(
      yield* Effect.forEach(legacyRoots, (root) => projectStore.findActiveByWorkspaceRoot(root)),
    );

    if (Option.isNone(legacyProject) && !(yield* fileSystem.exists(legacyRoot))) {
      return NOTHING_DONE;
    }

    yield* fileSystem.makeDirectory(chatsRoot, { recursive: true });
    const chatsOwner = yield* projectStore.findActiveByWorkspaceRoot(chatsRoot);

    if (Option.isSome(legacyProject) && Option.isSome(chatsOwner)) {
      return yield* skip(
        chatsRoot,
        `Project ${chatsOwner.value.projectId} already uses the chats folder.`,
      );
    }

    if (Option.isSome(legacyProject)) {
      const reRoot: ProjectService.ProjectUpdateInput = {
        commandId: yield* commandId,
        projectId: legacyProject.value.projectId,
        workspaceRoot: chatsRoot,
      };

      yield* projects.update(
        legacyProject.value.title === LEGACY_PROJECT_TITLE ? { ...reRoot, title: "Chats" } : reRoot,
      );
    }

    const systemProjectId: Option.Option<ProjectId> = Option.orElse(
      Option.map(legacyProject, (project) => project.projectId),
      () => Option.map(chatsOwner, (project) => project.projectId),
    );

    const folders = new Map<
      string,
      { readonly from: string; readonly threads: Array<Candidate> }
    >();

    const rootThreads: Array<Candidate> = [];
    // Folders another project still uses, as a thread's folder or as its root.
    const foreign = new Set<string>();
    const inLegacyRoot = (folder: string) => path.join(legacyRoot, path.basename(folder));

    for (const shell of yield* projectStore.listShells()) {
      if (
        !Option.contains(systemProjectId, shell.id) &&
        isLegacyRoot(path.dirname(shell.workspaceRoot))
      ) {
        foreign.add(folderKey(inLegacyRoot(shell.workspaceRoot)));
      }
    }

    // Deleted threads are not listed; their folders stay where they are.
    for (const binding of yield* projections.getThreadWorktreePaths({ includeArchived: true })) {
      const atRoot = isLegacyRoot(binding.worktreePath);

      if (!atRoot && !isLegacyRoot(path.dirname(binding.worktreePath))) continue;
      const shell = yield* threads.getThreadShell(binding.threadId);
      const ours = shell !== null && Option.contains(systemProjectId, shell.projectId);

      if (atRoot) {
        if (ours) rootThreads.push(binding);
        continue;
      }

      const from = inLegacyRoot(binding.worktreePath);

      if (!ours) {
        foreign.add(folderKey(from));
        continue;
      }

      const folder = folders.get(folderKey(from));

      if (folder === undefined) folders.set(folderKey(from), { from, threads: [binding] });
      else folder.threads.push(binding);
    }

    const results = yield* Effect.forEach(folders, ([key, folder]) =>
      foreign.has(key)
        ? skip(folder.from, "Another project uses this folder.")
        : migrateFolder(folder.from, folder.threads).pipe(skipOnFailure(folder.from)),
    );

    const atRoot = yield* migrateRootThreads(rootThreads).pipe(skipOnFailure(legacyRoot));

    const legacyRootRemoved =
      atRoot.skipped.length === 0 && (yield* removeEmptyDirectory(legacyRoot));

    const report = sum([...results, atRoot], legacyRootRemoved);

    if (report.moved + report.repointed + report.skipped.length > 0 || legacyRootRemoved) {
      yield* Effect.logInfo("Migrated chat folders", report);
    }

    return report;
  });

  const run = managedFolders.scratchRoot.pipe(
    Effect.flatMap((root) => (Option.isNone(root) ? Effect.succeed(NOTHING_DONE) : migrate)),
    skipOnFailure(legacyRoot),
    Effect.withSpan("ChatsFolderMigration.run"),
  );

  return ChatsFolderMigration.of({ run });
});

export const layer = Layer.effect(ChatsFolderMigration, make);
