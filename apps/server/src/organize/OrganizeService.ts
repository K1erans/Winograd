import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  type OrganizeAcceptInput,
  type OrganizeAcceptResult,
  type OrganizeBoard,
  type OrganizeEditInput,
  type OrganizeGroup,
  OrganizeGroupId,
  type OrganizeMoveSkip,
  type OrganizePreview,
  type OrganizeSweepResult,
  type OrganizeSweepStatus,
  type OrganizeUndoInput,
  type OrganizeUndoResult,
} from "@t3tools/contracts/organize";
import type { ProjectRouteSkipReason } from "@t3tools/contracts/project";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import type * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Jev from "../project/Jev.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectRouter from "../project/ProjectRouter.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  afterNotice,
  applyEdit,
  canUndo,
  chatView,
  EMPTY_STATE,
  isInPlace,
  groupView,
  isAvailable,
  isLoose,
  isPairRejected,
  isPlaced,
  isUnfinished,
  keptBySweep,
  lastActivityAt,
  liveGroups,
  memberIds,
  newGroupRecord,
  newGroupRepresentatives,
  NOT_ON_BOARD,
  type OrganizeGroupRecord,
  type OrganizeMember,
  type OrganizeState,
  projectGroupRecord,
  proposedGroup,
  replaceGroup,
  splitClusters,
  topicsToCompare,
  withMember,
} from "./organizeBoard.ts";
import {
  type AskSameTopic,
  chatText,
  type Cluster,
  groupChats,
  type LooseChat,
  sameTopicRequest,
  sweepScope,
} from "./organizeGrouping.ts";
import * as OrganizeStore from "./OrganizeStore.ts";

const SAME_TOPIC_TIMEOUT = Duration.seconds(10);
const READ_CHATS = "Could not read your chats.";
const READ_PROJECTS = "Could not read your projects.";
const SAVE_FAILED = "Could not save the Organize board.";
const SWEEP_RUNNING = "Organize is still looking at your chats. Try again when it finishes.";
const NOT_IN_CHATS = "This chat is no longer in Chats.";
const MOVED_SINCE = "Moved since Organize put it here.";
const CHAT_UNAVAILABLE = "This chat is no longer available.";
const NEW_FOLDER_NOTE = "Its folder was gone, so it went back to a new Chats folder.";

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

export class OrganizeError extends Schema.TaggedError<OrganizeError>()("OrganizeError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

/** Proposes moving loose chats into projects, and grouping chats that share a topic into new ones. */
export class OrganizeService extends Context.Service<
  OrganizeService,
  {
    /** The board now, then again on every change. */
    readonly board: Stream.Stream<OrganizeBoard>;
    readonly preview: Effect.Effect<OrganizePreview>;
    /** Starts a sweep in the background; asks Jev nothing when it does not start. */
    readonly sweep: Effect.Effect<OrganizeSweepResult, OrganizeError>;
    readonly edit: (input: OrganizeEditInput) => Effect.Effect<void, OrganizeError>;
    readonly accept: (
      input: OrganizeAcceptInput,
    ) => Effect.Effect<OrganizeAcceptResult, OrganizeError>;
    readonly undo: (input: OrganizeUndoInput) => Effect.Effect<OrganizeUndoResult, OrganizeError>;
    /** Notices new themes as chats finish turns, and refreshes the board as its chats' runs change. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("wino/organize/OrganizeService") {}

type AcceptOutcome = OrganizeAcceptResult["results"][number];

/** Why a sweep stopped asking: Jev failed, or routing was turned off or lost its key meanwhile. */
type SweepStop = Jev.JevCallError | Extract<Jev.JevAccess, { readonly _tag: "Skipped" }>;

const make = Effect.gen(function* () {
  const store = yield* OrganizeStore.OrganizeStore;
  const jev = yield* Jev.Jev;
  const router = yield* ProjectRouter.ProjectRouter;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const threadWorkspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const engine = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;

  // Organize is optional: a board that no longer reads must not keep the server from starting.
  const loaded = yield* store.load.pipe(
    Effect.catchTags({
      OrganizeStoreError: (error) =>
        Effect.logError("Organize could not read its board and starts with an empty one", {
          cause: error,
        }).pipe(Effect.as(EMPTY_STATE)),
    }),
  );

  const state = yield* Ref.make(loaded);
  /** The running sweep's progress; null when no sweep runs. */
  const running = yield* Ref.make<OrganizeSweepStatus | null>(null);
  /** Bumped by every finished sweep, so noticing can drop an answer a sweep made stale. */
  const sweeps = yield* Ref.make(0);
  const writes = yield* Semaphore.make(1);
  const serialized = writes.withPermits(1);
  const changes = yield* PubSub.unbounded<OrganizeBoard>();
  const lastPublished = yield* Ref.make("");
  /** The groups last shown, so sweep progress goes out without checking every chat again. */
  const shownGroups = yield* Ref.make<ReadonlyArray<OrganizeGroup> | null>(null);

  const newId = random.uuidV4().pipe(Effect.orDie, Effect.map(OrganizeGroupId.make));

  const projectList = projects
    .listShells()
    .pipe(Effect.mapError((cause) => new OrganizeError({ reason: READ_PROJECTS, cause })));

  const chatsIdIn = (listed: ReadonlyArray<OrchestrationProjectShell>) =>
    Effect.filter(listed, (shell) => managedFolders.isScratchProject(shell.id)).pipe(
      Effect.map((found) => found[0]?.id ?? null),
    );

  const shellsById = (threadIds: ReadonlyArray<ThreadId>) =>
    threadIds.length === 0
      ? Effect.succeed(new Map<ThreadId, OrchestrationV2ThreadShell>())
      : projections.getShellSnapshot({ threadIds }).pipe(
          Effect.map(
            (snapshot) =>
              new Map(
                [...snapshot.threads, ...snapshot.archivedThreads].map((shell) => [
                  shell.id,
                  shell,
                ]),
              ),
          ),
          Effect.mapError((cause) => new OrganizeError({ reason: READ_CHATS, cause })),
        );

  const threadShell = (threadId: ThreadId) =>
    projections
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new OrganizeError({ reason: READ_CHATS, cause })));

  const firstMessages = (threadIds: ReadonlyArray<ThreadId>) =>
    store
      .firstUserMessages(threadIds)
      .pipe(Effect.mapError((cause) => new OrganizeError({ reason: READ_CHATS, cause })));

  /** The groups to show, each proposed chat with why it can't move right now. */
  const boardGroups = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const shells = yield* shellsById(memberIds(current.groups));
    const listed = yield* projectList;
    const chatsId = yield* chatsIdIn(listed);
    const projectGroups: Array<OrganizeGroup> = [];
    const newGroups: Array<OrganizeGroup> = [];
    const accepted: Array<OrganizeGroup> = [];

    for (const group of current.groups) {
      if (group.status === "accepted") {
        if (canUndo(group, shells)) {
          const chats = group.members.map((member) => chatView(member, shells, member.note));
          accepted.push(groupView(group, chats, true));
        }

        continue;
      }

      const shown = group.members.filter(
        (member) => member.state === "moved" || isLoose(shells.get(member.threadId), chatsId),
      );

      if (shown.length === 0) continue;

      const destinationGone =
        group.target.kind === "project" && !isAvailable(listed, group.target.projectId);

      const chats = yield* Effect.forEach(shown, (member) => {
        if (member.state === "moved") return Effect.succeed(chatView(member, shells, null));

        if (destinationGone) {
          return Effect.succeed(
            chatView(member, shells, ThreadWorkspaceService.DESTINATION_UNAVAILABLE),
          );
        }

        return threadWorkspace
          .moveRefusal(member.threadId)
          .pipe(Effect.map((refusal) => chatView(member, shells, refusal)));
      });

      (group.target.kind === "project" ? projectGroups : newGroups).push(
        groupView(group, chats, false),
      );
    }

    return [...projectGroups, ...newGroups, ...accepted];
  }).pipe(Effect.withSpan("OrganizeService.boardGroups"));

  const boardOf = Effect.fn("OrganizeService.boardOf")(function* (
    groups: ReadonlyArray<OrganizeGroup>,
  ) {
    const board: OrganizeBoard = {
      sweep: (yield* Ref.get(running)) ?? (yield* Ref.get(state)).sweep,
      groups,
    };

    return board;
  });

  const currentBoard = boardGroups.pipe(
    Effect.tap((groups) => Ref.set(shownGroups, groups)),
    Effect.flatMap(boardOf),
  );

  const send = (board: OrganizeBoard) => {
    const json = JSON.stringify(board);

    return Ref.getAndSet(lastPublished, json).pipe(
      Effect.flatMap((previous) =>
        previous === json ? Effect.void : PubSub.publish(changes, board),
      ),
    );
  };

  const publish = currentBoard.pipe(
    Effect.flatMap(send),
    Effect.catchCause((cause) => Effect.logWarning("Organize board refresh failed", { cause })),
  );

  /** Publishes a change to the sweep's status alone, with the groups last shown. */
  const publishStatus = Ref.get(shownGroups).pipe(
    Effect.flatMap((groups) =>
      groups === null ? publish : boardOf(groups).pipe(Effect.flatMap(send)),
    ),
  );

  const commit = (next: OrganizeState) =>
    store.save(next).pipe(
      Effect.mapError((cause) => new OrganizeError({ reason: SAVE_FAILED, cause })),
      Effect.andThen(Ref.set(state, next)),
      Effect.andThen(publish),
    );

  const board: OrganizeService["Service"]["board"] = Stream.callback<OrganizeBoard>(
    (mailbox) =>
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const now = yield* currentBoard.pipe(Effect.option);

        if (Option.isSome(now)) Queue.offerUnsafe(mailbox, now.value);
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runForEach((next) => Effect.sync(() => Queue.offerUnsafe(mailbox, next))),
          Effect.forkScoped,
        );
      }),
    { bufferSize: 1, strategy: "sliding" },
  );

  const scopePlan = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError((cause) => new OrganizeError({ reason: READ_CHATS, cause })),
    );

    const lookbackDays = settings.projectRouting.lookbackDays;
    const nowMs = yield* Clock.currentTimeMillis;
    const chatsId = yield* chatsIdIn(yield* projectList);
    // An interrupted accept's chats stay with its group until accept finishes it.
    const held = new Set(memberIds((yield* Ref.get(state)).groups.filter(isUnfinished)));

    const loose =
      chatsId === null
        ? []
        : (yield* projections
            .getShellSnapshot({ projectId: chatsId })
            .pipe(
              Effect.mapError((cause) => new OrganizeError({ reason: READ_CHATS, cause })),
            )).threads.filter((shell) => isLoose(shell, chatsId) && !held.has(shell.id));

    const { inScope, leftOut } = sweepScope(
      loose.map((shell) => ({
        threadId: shell.id,
        title: shell.title,
        text: "",
        activityAt: lastActivityAt(shell),
      })),
      { nowMs, lookbackDays },
    );

    const messages = yield* firstMessages(inScope.map((chat) => chat.threadId));

    const chats = inScope.flatMap((chat): ReadonlyArray<LooseChat> => {
      const text = chatText(chat.title, messages.get(chat.threadId) ?? null);

      return text === null ? [] : [{ ...chat, text }];
    });

    return { lookbackDays, chats, leftOut };
  });

  const preview: OrganizeService["Service"]["preview"] = Effect.gen(function* () {
    const access = yield* jev.access;
    const plan = yield* scopePlan;

    return {
      readiness: Jev.JevAccess.$match(access, {
        Ready: () => "ready" as const,
        Skipped: ({ reason }) => reason,
      }),
      lookbackDays: plan.lookbackDays,
      chatCount: plan.chats.length,
      leftOut: plan.leftOut,
    } satisfies OrganizePreview;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Organize preview failed", { cause }).pipe(
        Effect.as({
          readiness: "unavailable",
          lookbackDays: 30,
          chatCount: 0,
          leftOut: 0,
        } satisfies OrganizePreview),
      ),
    ),
    Effect.withSpan("OrganizeService.preview"),
  );

  /** The key to ask with now: routing can be turned off, or its key removed, while a sweep runs. */
  const currentKey = jev.access.pipe(
    Effect.flatMap(
      Jev.JevAccess.$match({
        Ready: ({ apiKey }) => Effect.succeed(apiKey),
        Skipped: (skipped) => Effect.fail(skipped),
      }),
    ),
  );

  const askSameTopic =
    <E>(
      apiKey: Effect.Effect<Redacted.Redacted<string>, E>,
    ): AskSameTopic<E | Jev.JevCallError, never> =>
    (chat, reps) => {
      const { repByKey, ...request } = sameTopicRequest(chat, reps);

      return apiKey.pipe(
        Effect.flatMap((key) => jev.ask({ apiKey: key, timeout: SAME_TOPIC_TIMEOUT, ...request })),
        Effect.map(
          (answers) =>
            new Map(
              [...answers].flatMap(([key, probability]) => {
                const threadId = repByKey.get(key);

                return threadId === undefined ? [] : [[threadId, probability] as const];
              }),
            ),
        ),
      );
    };

  const setChecked = (checked: number) =>
    Ref.update(running, (status) => (status === null ? null : { ...status, checked })).pipe(
      Effect.andThen(publishStatus),
    );

  /** Step 1: the best unrejected project for each chat, until a call fails. */
  const matchProjects = Effect.fn("OrganizeService.matchProjects")(function* (
    chats: ReadonlyArray<LooseChat>,
    start: OrganizeState,
  ) {
    const proposals = new Map<ProjectId, Array<ThreadId>>();
    const leftovers: Array<LooseChat> = [];
    let answered = 0;
    const candidates = yield* router.candidates.pipe(Effect.option);

    const outcome = (stopped: ProjectRouteSkipReason | undefined) => ({
      proposals,
      leftovers,
      answered,
      stopped,
    });

    if (Option.isNone(candidates)) return outcome("unavailable");

    for (const chat of chats) {
      const scored = yield* currentKey.pipe(
        Effect.flatMap((apiKey) => router.score(chat.text, apiKey, candidates.value)),
        Effect.result,
      );

      if (Result.isFailure(scored)) return outcome(scored.failure.reason);
      yield* setChecked(++answered);

      const best = scored.success.find(
        (match) =>
          match.score >= Jev.JEV_MATCH_THRESHOLD &&
          !isPairRejected(start, chat.threadId, match.projectId),
      );

      if (best === undefined) leftovers.push(chat);
      else proposals.set(best.projectId, [...(proposals.get(best.projectId) ?? []), chat.threadId]);
    }

    return outcome(undefined);
  });

  /** Asks Jev about each chat outside the lock, then replaces the proposals in one write. */
  const runSweep = Effect.fn("OrganizeService.runSweep")(function* (
    chats: ReadonlyArray<LooseChat>,
  ) {
    const start = yield* Ref.get(state);
    const matched = yield* matchProjects(chats, start);
    // A chat counts once Jev answered it in step 1; one step 2 never reached is taken back off.
    let checked = matched.answered;
    let stopped = matched.stopped;
    let clusters: ReadonlyArray<Cluster> = [];

    if (stopped === undefined) {
      const grouping = yield* groupChats(
        matched.leftovers.filter((chat) => !start.excluded.includes(chat.threadId)),
        [],
        askSameTopic<SweepStop>(currentKey),
      );

      stopped = grouping.error?.reason;
      checked -= grouping.unanswered.length;
      clusters = grouping.clusters;
    }

    yield* serialized(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        const status = yield* Ref.get(running);
        const finishedAt = DateTime.formatIso(yield* DateTime.now);
        yield* Ref.set(running, null);
        yield* Ref.update(sweeps, (count) => count + 1);

        const sweep: OrganizeSweepStatus | null =
          status === null
            ? current.sweep
            : {
                ...status,
                state: stopped === undefined ? "done" : "stopped",
                finishedAt,
                checked,
                ...(stopped === undefined ? undefined : { skipped: stopped }),
              };

        // Stopped before Jev answered anything, it has nothing better than the board it found.
        if (stopped !== undefined && checked === 0) return yield* commit({ ...current, sweep });

        const chatsId = yield* chatsIdIn(yield* projectList);

        const candidateIds = [
          ...new Set([
            ...[...matched.proposals.values()].flat(),
            ...clusters.flatMap((cluster) => cluster.members),
          ]),
        ];

        const candidateShells = yield* shellsById(candidateIds);
        const stillLoose = (threadId: ThreadId) => isLoose(candidateShells.get(threadId), chatsId);

        const projectGroups = yield* Effect.forEach(matched.proposals, ([projectId, threadIds]) =>
          newId.pipe(
            Effect.map((id) =>
              projectGroupRecord(
                id,
                projectId,
                threadIds.filter(
                  (threadId) =>
                    stillLoose(threadId) && !isPairRejected(current, threadId, projectId),
                ),
              ),
            ),
          ),
        );

        const { ready, pending } = splitClusters(
          clusters.map((cluster) => ({
            ...cluster,
            members: cluster.members.filter(stillLoose),
          })),
          current.excluded,
        );

        const newGroups = yield* Effect.forEach(ready, (cluster) =>
          newId.pipe(Effect.map((id) => newGroupRecord(id, cluster, false))),
        );

        yield* commit({
          ...current,
          groups: [
            ...keptBySweep(current.groups, yield* shellsById(memberIds(current.groups))),
            ...projectGroups.filter((group) => group.members.length > 0),
            ...newGroups,
          ],
          clusters: pending,
          sweep,
        });
      }),
    );
  });

  const sweep: OrganizeService["Service"]["sweep"] = Effect.gen(function* () {
    const access = yield* jev.access;

    if (Jev.JevAccess.$is("Skipped")(access)) {
      return { started: false, readiness: access.reason } satisfies OrganizeSweepResult;
    }

    const plan = yield* scopePlan;

    const status: OrganizeSweepStatus = {
      state: "running",
      startedAt: DateTime.formatIso(yield* DateTime.now),
      finishedAt: null,
      lookbackDays: plan.lookbackDays,
      total: plan.chats.length,
      checked: 0,
      leftOut: plan.leftOut,
    };

    const claimed = yield* serialized(
      Ref.modify(running, (current) => (current === null ? [true, status] : [false, current])),
    );

    if (!claimed) return { started: false, readiness: "ready" } satisfies OrganizeSweepResult;
    yield* publishStatus;
    yield* runSweep(plan.chats).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Organize sweep failed", { cause })),
      Effect.ensuring(Ref.set(running, null).pipe(Effect.andThen(publishStatus))),
      Effect.forkIn(scope),
    );

    return { started: true, readiness: "ready" } satisfies OrganizeSweepResult;
  }).pipe(Effect.withSpan("OrganizeService.sweep"));

  /** Refuses a change a running sweep's result would overwrite. */
  const unlessSweeping = Ref.get(running).pipe(
    Effect.flatMap((status) =>
      status === null ? Effect.void : Effect.fail(new OrganizeError({ reason: SWEEP_RUNNING })),
    ),
  );

  const edit: OrganizeService["Service"]["edit"] = Effect.fn("OrganizeService.edit")(
    function* (input) {
      yield* serialized(
        Effect.gen(function* () {
          // Dismissing the sidebar notice changes nothing a sweep replaces.
          if (input.type !== "markSeen") yield* unlessSweeping;
          const edited = applyEdit(yield* Ref.get(state), input);

          if (Result.isFailure(edited)) {
            return yield* new OrganizeError({ reason: edited.failure });
          }

          yield* commit(edited.success);
        }),
      );
    },
  );

  /** Moves one chat and records it, as one step an interrupt can't split. */
  const moveMember = Effect.fn("OrganizeService.moveMember")(function* (
    group: OrganizeGroupRecord,
    member: OrganizeMember,
    projectId: ProjectId,
    chatsId: ProjectId | null,
  ) {
    const shell = yield* threadShell(member.threadId);

    if (!isLoose(shell, chatsId)) return Result.fail(NOT_IN_CHATS);

    const moved = yield* threadWorkspace
      .moveWorkspace({ threadId: member.threadId, target: { type: "project", projectId } })
      .pipe(Effect.result);

    // A move can fail after the chat moved (its scheduled tasks); it is in the project either way.
    if (Result.isFailure(moved) && (yield* threadShell(member.threadId))?.projectId !== projectId) {
      return Result.fail(moved.failure.reason);
    }

    const next = withMember(group, {
      ...member,
      state: "moved",
      note: null,
      originalFolder: shell.worktreePath,
    });

    yield* commit(replaceGroup(yield* Ref.get(state), next));

    return Result.succeed(next);
  }, Effect.uninterruptible);

  /** Where a group's chats go: its project, or the one accept made for it, made now if needed. */
  const destinationOf = Effect.fn("OrganizeService.destinationOf")(function* (
    group: OrganizeGroupRecord,
    listed: ReadonlyArray<OrchestrationProjectShell>,
  ) {
    const target = group.target;

    if (target.kind === "project") {
      return isAvailable(listed, target.projectId)
        ? Result.succeed(target.projectId)
        : Result.fail(ThreadWorkspaceService.DESTINATION_UNAVAILABLE);
    }

    // An interrupted accept already made the project: reuse it rather than make another.
    if (group.acceptedProjectId !== null && isAvailable(listed, group.acceptedProjectId)) {
      return Result.succeed(group.acceptedProjectId);
    }

    const created = yield* managedFolders
      .createNamedProject(
        target.parentProjectId === null
          ? { name: target.name }
          : { name: target.name, parentProjectId: target.parentProjectId },
      )
      .pipe(
        Effect.tap(({ projectId }) =>
          Ref.get(state).pipe(
            Effect.flatMap((current) =>
              commit(replaceGroup(current, { ...group, acceptedProjectId: projectId })),
            ),
          ),
        ),
        Effect.uninterruptible,
        Effect.result,
      );

    return Result.isSuccess(created)
      ? Result.succeed(created.success.projectId)
      : Result.fail(created.failure.message);
  });

  const acceptGroup = Effect.fn("OrganizeService.acceptGroup")(function* (
    groupId: OrganizeGroupId,
  ) {
    const found = proposedGroup(yield* Ref.get(state), groupId);

    if (found === undefined) {
      return { groupId, moved: 0, skipped: [], error: NOT_ON_BOARD } satisfies AcceptOutcome;
    }

    const listed = yield* projectList;
    const chatsId = yield* chatsIdIn(listed);
    const shells = yield* shellsById(found.members.map((member) => member.threadId));
    const skipped: Array<OrganizeMoveSkip> = [];
    const movable: Array<OrganizeMember> = [];

    for (const member of found.members) {
      if (member.state === "moved") continue;

      const refusal = isLoose(shells.get(member.threadId), chatsId)
        ? yield* threadWorkspace.moveRefusal(member.threadId)
        : NOT_IN_CHATS;

      if (refusal === null) movable.push(member);
      else skipped.push({ threadId: member.threadId, reason: refusal });
    }

    if (movable.length === 0 && !isUnfinished(found)) {
      return { groupId, moved: 0, skipped } satisfies AcceptOutcome;
    }

    const destination = yield* destinationOf(found, listed);

    if (Result.isFailure(destination)) {
      return { groupId, moved: 0, skipped: [], error: destination.failure } satisfies AcceptOutcome;
    }

    let group: OrganizeGroupRecord = {
      ...(proposedGroup(yield* Ref.get(state), groupId) ?? found),
      acceptedProjectId: destination.success,
    };

    for (const member of movable) {
      const moved = yield* moveMember(group, member, destination.success, chatsId);

      if (Result.isSuccess(moved)) group = moved.success;
      else skipped.push({ threadId: member.threadId, reason: moved.failure });
    }

    const moved = group.members.filter((member) => member.state === "moved").length;

    if (moved === 0) return { groupId, moved, skipped } satisfies AcceptOutcome;

    const reasons = new Map(skipped.map((skip) => [skip.threadId, skip.reason]));

    yield* commit(
      replaceGroup(yield* Ref.get(state), {
        ...group,
        status: "accepted",
        unseen: false,
        members: group.members.map((member) =>
          member.state === "moved"
            ? member
            : { ...member, state: "skipped", note: reasons.get(member.threadId) ?? null },
        ),
      }),
    );

    return { groupId, moved, skipped } satisfies AcceptOutcome;
  });

  const accept: OrganizeService["Service"]["accept"] = Effect.fn("OrganizeService.accept")(
    function* (input) {
      return yield* serialized(
        unlessSweeping.pipe(
          Effect.andThen(Effect.forEach(input.groupIds, acceptGroup)),
          Effect.map((results) => ({ results })),
        ),
      );
    },
  );

  const undoGroup = Effect.fn("OrganizeService.undoGroup")(function* (groupId: OrganizeGroupId) {
    const group = (yield* Ref.get(state)).groups.find(
      (candidate) => candidate.id === groupId && candidate.status === "accepted",
    );

    if (group === undefined) return yield* new OrganizeError({ reason: NOT_ON_BOARD });
    const shells = yield* shellsById(group.members.map((member) => member.threadId));
    const skipped: Array<OrganizeMoveSkip> = [];
    const notes: Array<OrganizeMoveSkip> = [];
    const members: Array<OrganizeMember> = [];
    let returnedCount = 0;

    for (const member of group.members) {
      if (member.state !== "moved") {
        members.push({ ...member, note: null });
        continue;
      }

      const shell = shells.get(member.threadId);

      const returned =
        shell === undefined || shell.archivedAt !== null || shell.deletedAt !== null
          ? Result.fail(CHAT_UNAVAILABLE)
          : !isInPlace(member, group, shells)
            ? Result.fail(MOVED_SINCE)
            : yield* threadWorkspace
                .returnToChats({ threadId: member.threadId, folder: member.originalFolder })
                .pipe(
                  Effect.mapError((error) => error.reason),
                  Effect.result,
                );

      if (Result.isFailure(returned)) {
        skipped.push({ threadId: member.threadId, reason: returned.failure });
        members.push({ ...member, note: returned.failure });
        continue;
      }

      returnedCount += 1;
      const note = returned.success.restored ? null : NEW_FOLDER_NOTE;
      members.push({ ...member, state: "returned", note });

      // The board drops the group once nothing is left to undo, so the result carries the note too.
      if (note !== null) notes.push({ threadId: member.threadId, reason: note });
    }

    const createdProjectId = group.target.kind === "new" ? group.acceptedProjectId : null;

    if (createdProjectId !== null) {
      yield* Effect.gen(function* () {
        const left = yield* projections.getShellSnapshot({ projectId: createdProjectId });

        const children = (yield* projects.listShells()).filter(
          (project) => project.parentProjectId === createdProjectId && project.archivedAt === null,
        );

        // Archiving cascades into sub-projects, so a project that holds one stays.
        if (left.threads.length > 0 || children.length > 0) return;
        yield* projects.update({
          commandId: CommandId.make(`organize-archive:${yield* newId}`),
          projectId: createdProjectId,
          archived: true,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Organize could not archive an emptied project", { cause }),
        ),
      );
    }

    const next = { ...group, members };
    const after = yield* shellsById(members.map((member) => member.threadId));
    const latest = yield* Ref.get(state);

    yield* commit(
      canUndo(next, after)
        ? replaceGroup(latest, next)
        : { ...latest, groups: latest.groups.filter((candidate) => candidate.id !== groupId) },
    );

    return { returned: returnedCount, skipped, notes } satisfies OrganizeUndoResult;
  });

  const undo: OrganizeService["Service"]["undo"] = Effect.fn("OrganizeService.undo")(
    function* (input) {
      return yield* serialized(undoGroup(input.groupId));
    },
  );

  /** Compares a new chat that just finished its first turn with the newest topics, in one call. */
  const notice = Effect.fn("OrganizeService.notice")(function* (threadId: ThreadId) {
    if ((yield* Ref.get(running)) !== null) return;
    const chatsId = yield* chatsIdIn(yield* projectList);
    const shell = yield* threadShell(threadId);

    if (!isLoose(shell, chatsId)) return;
    const current = yield* Ref.get(state);
    const groupShells = yield* shellsById(memberIds(current.groups));

    const placed = (latest: OrganizeState) => isPlaced(liveGroups(latest, groupShells), threadId);

    if (placed(current)) return;
    // Only now: reading the key can mean asking a secret provider.
    const access = yield* jev.access;

    if (Jev.JevAccess.$is("Skipped")(access)) return;
    const text = chatText(shell.title, (yield* firstMessages([threadId])).get(threadId) ?? null);

    if (text === null) return;
    const sweepsBefore = yield* Ref.get(sweeps);

    const chat: LooseChat = {
      threadId,
      title: shell.title,
      text,
      activityAt: lastActivityAt(shell),
    };

    const groupReps = newGroupRepresentatives(current);

    const topics = topicsToCompare(current, {
      shells: yield* shellsById([
        ...current.clusters.map((cluster) => cluster.representative.threadId),
        ...groupReps,
      ]),
      firstMessages: yield* firstMessages(groupReps),
      chatsProjectId: chatsId,
    });

    const grouping = yield* groupChats(
      [chat],
      topics,
      askSameTopic(Effect.succeed(access.apiKey)),
      {
        maxCallsPerChat: 1,
      },
    );

    if (grouping.error !== undefined) {
      return yield* Effect.logWarning("Organize noticing skipped", {
        reason: grouping.error.reason,
        category: grouping.error.category,
      });
    }

    const joined = grouping.clusters.find((cluster) => cluster.members.includes(threadId));

    if (joined === undefined) return;
    const newGroupId = yield* newId;

    yield* serialized(
      Effect.gen(function* () {
        const latest = yield* Ref.get(state);

        if ((yield* Ref.get(sweeps)) !== sweepsBefore || (yield* Ref.get(running)) !== null) {
          return;
        }

        // Re-check under the write lock: the chat may have moved or archived while Jev answered.
        const latestShell = yield* threadShell(threadId);

        if (!isLoose(latestShell, chatsId)) return;

        const latestGroupShells = yield* shellsById(memberIds(latest.groups));

        if (isPlaced(liveGroups(latest, latestGroupShells), threadId)) return;

        // Refresh the matched topic too: a cluster or group whose chats left Chats while Jev
        // answered must not count archived/moved members toward a new unseen group.
        const representative = joined.representative.threadId;

        const matchingCluster = latest.clusters.find(
          (cluster) => cluster.representative.threadId === representative,
        );

        let refreshedState = latest;
        let nextRepresentative = representative;

        if (matchingCluster !== undefined) {
          const clusterShells = yield* shellsById(matchingCluster.members);

          const looseMembers = matchingCluster.members.filter((id) =>
            isLoose(clusterShells.get(id), chatsId),
          );

          refreshedState = {
            ...latest,
            clusters: looseMembers.includes(matchingCluster.representative.threadId)
              ? latest.clusters.map((cluster) =>
                  cluster === matchingCluster ? { ...cluster, members: looseMembers } : cluster,
                )
              : latest.clusters.filter((cluster) => cluster !== matchingCluster),
          };
        } else if (representative !== chat.threadId) {
          const matchingGroup = latest.groups.find(
            (group) =>
              group.status === "proposed" &&
              group.target.kind === "new" &&
              group.members[0]?.threadId === representative,
          );

          if (
            matchingGroup !== undefined &&
            !matchingGroup.members.some((member) =>
              isLoose(latestGroupShells.get(member.threadId), chatsId),
            )
          ) {
            nextRepresentative = chat.threadId;
          }
        }

        yield* commit(
          afterNotice(refreshedState, {
            chat,
            representative: nextRepresentative,
            newGroupId,
          }),
        );
      }),
    );
  });

  const handle: OrganizeService["Service"]["handle"] = Effect.fn("OrganizeService.handle")(
    function* (event) {
      if (event.type !== "run.updated") return;

      const onBoard = (yield* Ref.get(state)).groups.some((group) =>
        group.members.some((member) => member.threadId === event.threadId),
      );

      if (onBoard) yield* publish;

      // Noticing looks at new chats: a chat's first turn, finished.
      if (TERMINAL_RUN_STATUSES.has(event.payload.status) && event.payload.ordinal === 1) {
        yield* notice(event.threadId);
      }
    },
    Effect.catchCause((cause) => Effect.logWarning("Organize noticing failed", { cause })),
  );

  const start: OrganizeService["Service"]["start"] = Effect.fn("OrganizeService.start")(
    function* () {
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, handle).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Organize event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return OrganizeService.of({ board, preview, sweep, edit, accept, undo, start, handle });
});

export const layer = Layer.effect(OrganizeService, make);
