/** An Organize service over an in-memory database, with a fake Jev and fake chats and projects. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { OrganizeBoard } from "@t3tools/contracts/organize";
import type { Project } from "@t3tools/contracts/project";
import { type SecretReference, SecretProviderId } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Jev from "../project/Jev.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectRouter from "../project/ProjectRouter.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OrganizeService from "./OrganizeService.ts";
import * as OrganizeStore from "./OrganizeStore.ts";

// SAFETY: fixtures fill only the fields Organize and the router read.
const fixture = <T>(value: DeepPartial<T>) => value as T;

export const KEY = "sk-typesafe-fixture-key";

export const VAULT_KEY: SecretReference = {
  provider: SecretProviderId.make("vault"),
  reference: "typesafe/key",
};

const DAY_MS = 24 * 60 * 60 * 1000;
export const BUSY = "Finish or stop the thread's current work before moving it.";
export const SWEEP_RUNNING = "Organize is still looking at your chats. Try again when it finishes.";
export const ROOT = "/organize-test";
export const CHATS = ProjectId.make("chats");
const COLLEGE = ProjectId.make("college");
export const CO510 = ProjectId.make("co510");
export const GARDEN = ProjectId.make("garden");

/** Each project's topic, by title: Jev says a chat is about a project when their topics match. */
const PROJECTS = [
  { id: CHATS, title: "Chats", topic: null },
  { id: COLLEGE, title: "College", topic: "college" },
  { id: CO510, title: "CO510", topic: "co510", parent: COLLEGE },
  { id: GARDEN, title: "Garden", topic: "garden" },
] as const;

export interface Chat {
  readonly id: string;
  readonly title: string;
  readonly topic: string;
  readonly message?: string;
  /** When the user last sent a message, or when the chat was made if `neverSent`. */
  readonly daysAgo?: number;
  /** When anything last touched the chat, such as auto-settle or a restart; defaults to `daysAgo`. */
  readonly updatedDaysAgo?: number;
  readonly neverSent?: boolean;
  projectId?: ProjectId;
  /** The chat's folder; null while it works in its project's folder. */
  folder?: string | null;
  archived?: boolean;
  readonly subagent?: boolean;
  readonly delegated?: boolean;
}

const SentRequest = Schema.Struct({
  state: Schema.Union([
    Schema.Struct({
      message: Schema.String,
      projects: Schema.Record(
        Schema.String,
        Schema.Struct({ title: Schema.String, path: Schema.optionalKey(Schema.String) }),
      ),
    }),
    Schema.Struct({
      chats: Schema.Record(
        Schema.String,
        Schema.Struct({ title: Schema.String, message: Schema.String }),
      ),
    }),
  ]),
  questions: Schema.Record(Schema.String, Schema.Struct({ instructions: Schema.String })),
});

type Sent = typeof SentRequest.Type;

const decodeSent = Schema.decodeUnknownSync(Schema.fromJsonString(SentRequest));

interface Options {
  readonly chats: ReadonlyArray<Chat>;
  readonly routing?: { readonly enabled: boolean; readonly apiKey: string | SecretReference };
  readonly lookbackDays?: number;
  /** Calls from this one on answer with `status`. */
  readonly failFrom?: { readonly call: number; readonly status: number };
  readonly busy?: ReadonlyArray<string>;
}

/** Switches the fakes read on every call, so a test can change them partway. */
interface Hooks {
  failFrom?: { readonly call: number; readonly status: number } | undefined;
  /** Runs inside each Jev call, before it answers. */
  onCall?: ((call: number) => Effect.Effect<void>) | undefined;
  /** Runs inside each project creation, after the project exists. */
  onCreate?: Effect.Effect<void> | undefined;
  /** Runs inside each move, after the chat moved; a failure fails the move. */
  onMove?:
    | ((
        threadId: ThreadId,
        move: number,
      ) => Effect.Effect<void, ThreadWorkspaceService.ThreadWorkspaceError>)
    | undefined;
  /** Chats folders deleted from disk: undo sends their chats to a new folder. */
  readonly missingFolders: Set<string>;
}

/** A user message as the projection stores it. */
const messagePayload = (text: string) => JSON.stringify({ text, attachments: [] });

export const projectShell = (project: {
  readonly id: ProjectId;
  readonly title: string;
  readonly parent?: ProjectId | null | undefined;
}): OrchestrationProjectShell => ({
  id: project.id,
  title: project.title,
  workspaceRoot: `${ROOT}/${project.id}`,
  defaultModelSelection: null,
  scripts: [],
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  parentProjectId: project.parent ?? null,
});

export const organizeWith = Effect.fn("test.organizeWith")(function* (options: Options) {
  const now = yield* Clock.currentTimeMillis;
  const chats: Array<Chat> = options.chats.map((chat) => ({ ...chat }));
  const projects = PROJECTS.map(projectShell);
  const hooks: Hooks = { failFrom: options.failFrom, missingFolders: new Set() };
  const sent: Array<Sent> = [];
  const created: Array<ProjectId> = [];
  const archived: Array<ProjectId> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let secretReads = 0;
  let refusalChecks = 0;
  let moves = 0;

  const chatById = (threadId: ThreadId) => chats.find((chat) => chat.id === threadId)!;

  const topicOfTitle = (title: string) =>
    PROJECTS.find((project) => project.title === title)?.topic ??
    chats.find((chat) => title.startsWith(chat.title))?.topic;

  const answer = (request: Sent) =>
    Object.fromEntries(
      Object.entries(request.questions).map(([key]) => {
        const state = request.state;

        const [left, right] =
          "message" in state
            ? [topicOfTitle(state.message), topicOfTitle(state.projects[key]!.title)]
            : [topicOfTitle(state.chats["c"]!.title), topicOfTitle(state.chats[key]!.title)];

        return [key, { type: "noul", noul: left !== undefined && left === right ? 0.9 : 0.1 }];
      }),
    );

  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const body = Predicate.isTagged(request.body, "Uint8Array")
        ? request.body.body
        : new Uint8Array();

      const decoded = decodeSent(new TextDecoder().decode(body));
      const call = sent.length;
      sent.push(decoded);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      yield* Effect.yieldNow;

      if (hooks.onCall !== undefined) yield* hooks.onCall(call);
      inFlight -= 1;

      const response =
        hooks.failFrom !== undefined && call >= hooks.failFrom.call
          ? new Response("", { status: hooks.failFrom.status })
          : Response.json({
              model: "jev-latest",
              answers: answer(decoded),
              usage: { input_tokens: 10, output_tokens: 1 },
            });

      return HttpClientResponse.fromWeb(request, response);
    }),
  );

  const daysAgo = (days: number) => DateTime.makeUnsafe(now - days * DAY_MS);

  const shellOf = (chat: Chat) => {
    const shell: DeepPartial<OrchestrationV2ThreadShell> = {
      id: ThreadId.make(chat.id),
      projectId: chat.projectId ?? CHATS,
      title: chat.title,
      worktreePath: chat.folder === undefined ? `${ROOT}/chats/${chat.id}` : chat.folder,
      lineage: {
        parentThreadId: chat.subagent === true ? ThreadId.make("parent") : null,
        relationshipToParent: chat.subagent === true ? "subagent" : null,
        rootThreadId: ThreadId.make(chat.id),
      },
      archivedAt: chat.archived === true ? DateTime.makeUnsafe(now) : null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      createdAt: daysAgo(chat.daysAgo ?? 1),
      latestUserMessageAt: chat.neverSent === true ? null : daysAgo(chat.daysAgo ?? 1),
      updatedAt: daysAgo(chat.updatedDaysAgo ?? chat.daysAgo ?? 1),
    };

    if (chat.delegated !== true) return fixture<OrchestrationV2ThreadShell>(shell);

    return fixture<OrchestrationV2ThreadShell>({
      ...shell,
      delegatedFrom: { threadId: ThreadId.make("remote") },
    });
  };

  const shells = () => chats.map(shellOf);

  const snapshotOf = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => ({
    schemaVersion: 1,
    snapshotSequence: 0,
    threads: threads.filter((shell) => shell.archivedAt === null),
    archivedThreads: threads.filter((shell) => shell.archivedAt !== null),
  });

  const archiveProject = (projectId: ProjectId) => {
    const at = projects.findIndex((project) => project.id === projectId);
    projects[at] = { ...projects[at]!, archivedAt: "2026-02-01T00:00:00.000Z" };
  };

  const routing = options.routing ?? { enabled: true, apiKey: KEY };

  const dependencies = Layer.mergeAll(
    OrganizeStore.layer,
    ProjectRouter.layer,
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({
      moveRefusal: (threadId) =>
        Effect.sync(() => {
          refusalChecks += 1;

          return options.busy?.includes(threadId) === true ? BUSY : null;
        }),
      moveWorkspace: Effect.fn("test.moveWorkspace")(function* ({ threadId, target }) {
        const chat = chatById(threadId);
        const projectId = target.type === "project" ? target.projectId : CHATS;
        chat.projectId = projectId;
        chat.folder = null;

        if (hooks.onMove !== undefined) yield* hooks.onMove(threadId, ++moves);

        return { projectId, cwd: `${ROOT}/${projectId}` };
      }),
      returnToChats: ({ threadId, folder }) =>
        Effect.sync(() => {
          const chat = chatById(threadId);
          const restored = folder !== null && !hooks.missingFolders.has(folder);
          chat.projectId = CHATS;
          chat.folder = restored ? folder : `${ROOT}/chats/${threadId}-new`;

          return { projectId: CHATS, cwd: chat.folder, restored };
        }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      listShells: () => Effect.sync(() => [...projects]),
      update: (input) =>
        Effect.sync(() => {
          if (input.archived === true) {
            archived.push(input.projectId);
            archiveProject(input.projectId);
          }

          return fixture<Project>({ id: input.projectId });
        }),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({}),
  ).pipe(
    Layer.provideMerge(Jev.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, client),
        ServerSettings.layerTest({
          projectRouting: { ...routing, lookbackDays: options.lookbackDays ?? 30 },
        }),
        Layer.mock(SecretResolver.SecretResolver)({
          read: (references) =>
            Effect.sync(() => {
              secretReads += references.length;

              return references.map(() => KEY);
            }),
          label: () => Effect.succeed("Vault"),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.sync(() => [...projects]),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          listActiveThreads: () =>
            Effect.succeed(
              shells()
                .filter((shell) => shell.archivedAt === null)
                .map((shell) => ({ ...shell, snoozedUntil: null })),
            ),
          getShellSnapshot: (filter) =>
            Effect.sync(() =>
              snapshotOf(
                shells().filter(
                  (shell) =>
                    (filter?.projectId === undefined || shell.projectId === filter.projectId) &&
                    (filter?.threadIds === undefined || filter.threadIds.includes(shell.id)),
                ),
              ),
            ),
          getThreadShell: (threadId) =>
            Effect.sync(() => shells().find((shell) => shell.id === threadId) ?? null),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedSome(`${ROOT}/${CHATS}`),
          isScratchProject: (projectId) => Effect.succeed(projectId === CHATS),
          namedProjectsRoot: `${ROOT}/projects`,
          createNamedProject: Effect.fn("test.createNamedProject")(function* (input) {
            const projectId = ProjectId.make(`created-${created.length + 1}`);
            created.push(projectId);
            projects.push(
              projectShell({ id: projectId, title: input.name, parent: input.parentProjectId }),
            );

            if (hooks.onCreate !== undefined) yield* hooks.onCreate;

            return { projectId, workspaceRoot: `${ROOT}/${projectId}` };
          }),
        }),
        Layer.mock(ServerConfig.ServerConfig)(
          // SAFETY: test fixture; the router reads only baseDir.
          { baseDir: ROOT } as ServerConfig.ServerConfig["Service"],
        ),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const context = yield* Layer.build(dependencies);
  const sql = Context.get(context, SqlClient.SqlClient);

  for (const [index, chat] of chats.entries()) {
    if (chat.message === undefined) continue;
    const at = DateTime.formatIso(DateTime.makeUnsafe(now - DAY_MS * 400 + index));
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (
        ${`${chat.id}-first`}, ${chat.id}, 'user', 0, ${at}, ${at},
        ${messagePayload(chat.message)}
      )
    `;
  }

  /** A new service over the same database, as after a restart. */
  const start = Layer.build(Layer.fresh(OrganizeService.layer)).pipe(
    Effect.provide(context),
    Effect.map((built) => Context.get(built, OrganizeService.OrganizeService)),
  );

  const organize = yield* start;

  const boardWhere = (
    service: OrganizeService.OrganizeService["Service"],
    ready: (board: OrganizeBoard) => boolean,
  ) =>
    service.board.pipe(
      Stream.filter(ready),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.timeout("10 seconds"),
    );

  const board = boardWhere(organize, () => true);

  /** Runs a sweep to its end and returns the board it left. */
  const sweep = Effect.gen(function* () {
    const result = yield* organize.sweep;
    assert.deepEqual(result, { started: true, readiness: "ready" });

    return yield* boardWhere(organize, (next) => next.sweep?.state !== "running");
  });

  const settings = Context.get(context, ServerSettings.ServerSettingsService);

  return {
    organize,
    start,
    board,
    boardWhere,
    sweep,
    sent,
    chats,
    chat: (id: string) => chatById(ThreadId.make(id)),
    created,
    archived,
    projects,
    archiveProject,
    hooks,
    sql,
    settings,
    maxInFlight: () => maxInFlight,
    secretReads: () => secretReads,
    refusalChecks: () => refusalChecks,
  };
});

/** Each group as its target and its chats' titles, which is what a reader of the board sees. */
export const summary = (board: OrganizeBoard) =>
  board.groups.map((group) => ({
    target: group.target.kind === "project" ? group.target.projectId : `new: ${group.target.name}`,
    status: group.status,
    chats: group.chats.map((chat) => chat.title),
  }));

export const groupFor = (board: OrganizeBoard, target: ProjectId | string) => {
  const group = board.groups.find((candidate) =>
    candidate.target.kind === "project"
      ? candidate.target.projectId === target
      : `new: ${candidate.target.name}` === target,
  );

  assert.isDefined(group);

  return group!;
};

export const sentTitles = (sent: ReadonlyArray<Sent>) =>
  sent.flatMap((request) =>
    "message" in request.state
      ? [request.state.message]
      : Object.values(request.state.chats).map((chat) => chat.title),
  );

/** A chat's run `ordinal` finished; the first is the chat's first turn. */
export const finishedTurn = (threadId: string, ordinal = 1) =>
  fixture<OrchestrationV2DomainEvent>({
    type: "run.updated",
    threadId: ThreadId.make(threadId),
    payload: { status: "completed", ordinal },
  });

export const BREAD = "new: Sourdough starter";

/** A seeded server: chats for CO510 and Garden, a bread topic, and chats Organize must not see. */
export const SEEDED: ReadonlyArray<Chat> = [
  { id: "co510-notes", title: "CO510 lecture notes", topic: "co510", message: "week 3 slides" },
  { id: "co510-essay", title: "CO510 essay draft", topic: "co510", daysAgo: 2 },
  { id: "tomato", title: "Tomato blight", topic: "garden", daysAgo: 3 },
  { id: "bread-1", title: "Sourdough starter", topic: "bread", daysAgo: 4 },
  { id: "bread-2", title: "Rye loaf ratios", topic: "bread", daysAgo: 5 },
  { id: "bread-3", title: "Oven spring trouble", topic: "bread", daysAgo: 6 },
  { id: "tax", title: "Tax return question", topic: "tax", daysAgo: 7 },
  { id: "old", title: "Ancient CO510 question", topic: "co510", daysAgo: 45 },
  { id: "archived", title: "Archived CO510 chat", topic: "co510", archived: true },
  { id: "subagent", title: "Subagent CO510 work", topic: "co510", subagent: true },
  { id: "delegated", title: "Delegated CO510 task", topic: "co510", delegated: true },
  { id: "in-garden", title: "Garden bed plan", topic: "garden", projectId: GARDEN },
];
