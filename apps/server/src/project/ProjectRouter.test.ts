import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type OrchestrationProjectShell,
  ProjectId,
  type ProjectRouteResult,
  type SecretReference,
  SecretProviderId,
  ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Jev from "./Jev.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectRouter from "./ProjectRouter.ts";

const KEY = "sk-typesafe-fixture-key";
const MESSAGE = "please bump the zebra dependency in the billing service";

const SentRequest = Schema.Struct({
  model: Schema.String,
  state: Schema.Struct({
    message: Schema.String,
    projects: Schema.Record(
      Schema.String,
      Schema.Struct({
        title: Schema.String,
        path: Schema.optionalKey(Schema.String),
        folder: Schema.String,
        recentThreads: Schema.Array(Schema.String),
        about: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  questions: Schema.Record(
    Schema.String,
    Schema.Struct({ type: Schema.String, instructions: Schema.String }),
  ),
});

const decodeSent = Schema.decodeUnknownSync(SentRequest);

interface Seen {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly redirect: string | undefined;
  readonly tracePropagation: boolean;
  readonly sent: typeof SentRequest.Type;
}

interface FakeProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly archived?: boolean;
  readonly updatedAt?: string;
  readonly parentProjectId?: ProjectId;
}

interface FakeThread {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly updatedAt: string;
  readonly subagent?: boolean;
}

const shellOf = (project: FakeProject): OrchestrationProjectShell => ({
  id: project.id,
  title: project.title,
  workspaceRoot: project.workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  archivedAt: project.archived === true ? "2026-01-01T00:00:00.000Z" : null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: project.updatedAt ?? "2026-01-01T00:00:00.000Z",
  ...(project.parentProjectId === undefined
    ? undefined
    : { parentProjectId: project.parentProjectId }),
});

const threadOf = (thread: FakeThread, index: number) => {
  const id = ThreadId.make(`thread-${index}`);

  return {
    id,
    projectId: thread.projectId,
    title: thread.title,
    lineage: {
      parentThreadId: thread.subagent === true ? ThreadId.make("parent") : null,
      relationshipToParent: thread.subagent === true ? ("subagent" as const) : null,
      rootThreadId: id,
    },
    settledOverride: null,
    settledAt: null,
    updatedAt: DateTime.makeUnsafe(thread.updatedAt),
  };
};

/** Answers every question with the probability scored for its project's title; absent titles stay unanswered. */
const answering =
  (scores: Readonly<Record<string, number>>): Reply =>
  (request, sent) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          model: "jev-latest",
          answers: Object.fromEntries(
            Object.entries(sent.state.projects).flatMap(([key, project]) => {
              const noul = scores[project.title];

              return noul === undefined ? [] : [[key, { type: "noul", noul }]];
            }),
          ),
          usage: { input_tokens: 10, output_tokens: 1 },
        }),
      ),
    );

type Reply = (
  request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
  sent: Seen["sent"],
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

interface Harness {
  readonly projects?: ReadonlyArray<FakeProject>;
  readonly threads?: ReadonlyArray<FakeThread>;
  readonly scratchRoot?: string;
  readonly baseDir?: string;
  readonly settings?: { readonly enabled: boolean; readonly apiKey?: string | SecretReference };
  readonly secretRead?: (reference: string) => string | undefined;
  readonly reply?: Reply;
  /** Reading the threads never finishes. */
  readonly threadsHang?: boolean;
}

const routerWith = Effect.fn("test.routerWith")(function* (harness: Harness) {
  const seen: Array<Seen> = [];
  const logs: Array<string> = [];

  const client = HttpClient.make((request, _url, _signal, fiber) => {
    const body = Predicate.isTagged(request.body, "Uint8Array")
      ? request.body.body
      : new Uint8Array();

    const sent = decodeSent(JSON.parse(new TextDecoder().decode(body)));

    seen.push({
      url: request.url,
      authorization: request.headers["authorization"],
      redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
      tracePropagation: fiber.getRef(HttpClient.TracerPropagationEnabled),
      sent,
    });

    return (harness.reply ?? (() => Effect.never))(request, sent);
  });

  const layer = ProjectRouter.layer.pipe(
    Layer.provide(Jev.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, client),
        ServerSettings.layerTest({
          projectRouting: {
            enabled: harness.settings?.enabled ?? true,
            apiKey: harness.settings?.apiKey ?? KEY,
          },
        }),
        Layer.mock(SecretResolver.SecretResolver)({
          read: (references) =>
            Effect.succeed(
              references.map((reference) => harness.secretRead?.(reference.reference)),
            ),
          label: () => Effect.succeed("Vault"),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          listShells: () => Effect.succeed((harness.projects ?? []).map(shellOf)),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          listActiveThreads: () =>
            harness.threadsHang === true
              ? Effect.never
              : Effect.succeed((harness.threads ?? []).map(threadOf)),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeed(Option.fromNullishOr(harness.scratchRoot)),
          namedProjectsRoot: "/unused",
        }),
        Layer.mock(ServerConfig.ServerConfig)(
          // SAFETY: test fixture; the router reads only baseDir.
          { baseDir: harness.baseDir ?? "/unused" } as ServerConfig.ServerConfig["Service"],
        ),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

  const router = yield* ProjectRouter.ProjectRouter.pipe(Effect.provide(layer));

  const route = (message = MESSAGE) =>
    router.route({ message }).pipe(
      Effect.provide(
        Logger.layer(
          [
            Logger.make(({ message: logged, logLevel, fiber }) =>
              logs.push(
                JSON.stringify({
                  logLevel,
                  logged,
                  annotations: fiber.getRef(References.CurrentLogAnnotations),
                }),
              ),
            ),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );

  return { router, route, seen, logs };
});

const assertNoLeak = (value: ReadonlyArray<ProjectRouteResult | string>) => {
  const text = JSON.stringify(value);

  assert.notInclude(text, KEY);
  assert.notInclude(text, MESSAGE);
};

const workspace = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-project-router-" });

  const folder = Effect.fn("test.folder")(function* (name: string, readme?: string) {
    const folderPath = path.join(root, name);
    yield* fileSystem.makeDirectory(folderPath, { recursive: true });

    if (readme !== undefined)
      yield* fileSystem.writeFileString(path.join(folderPath, "README.md"), readme);

    return folderPath;
  });

  return { root, folder };
});

const alphaId = ProjectId.make("project-alpha");
const betaId = ProjectId.make("project-beta");
const gammaId = ProjectId.make("project-gamma");
const scratchId = ProjectId.make("project-scratch");
const archivedId = ProjectId.make("project-archived");
const collegeId = ProjectId.make("project-college");
const co510Id = ProjectId.make("project-co510");
const assignment2Id = ProjectId.make("project-assignment-2");

const noMatches = { matches: [] } satisfies ProjectRouteResult;

it.layer(NodeServices.layer)("ProjectRouter", (it) => {
  it.effect("asks nobody while routing is off", () =>
    Effect.gen(function* () {
      const { route, seen } = yield* routerWith({ settings: { enabled: false } });

      assert.deepEqual(yield* route(), { matches: [], skipped: "disabled" });
      assert.lengthOf(seen, 0);
    }),
  );

  it.effect("asks nobody without a key, or when a named secret cannot be read", () =>
    Effect.gen(function* () {
      const empty = yield* routerWith({ settings: { enabled: true, apiKey: "  " } });

      assert.deepEqual(yield* empty.route(), { matches: [], skipped: "missingKey" });
      assert.lengthOf(empty.seen, 0);

      const unreadable = yield* routerWith({
        settings: {
          enabled: true,
          apiKey: { provider: SecretProviderId.make("vault"), reference: "typesafe/key" },
        },
        secretRead: () => undefined,
      });

      assert.deepEqual(yield* unreadable.route(), { matches: [], skipped: "missingKey" });
      assert.lengthOf(unreadable.seen, 0);
    }),
  );

  it.effect("asks nobody when there is no project to route to", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;
      const scratch = yield* folder("chats");
      const archived = yield* folder("archived");

      const { route, seen } = yield* routerWith({
        scratchRoot: scratch,
        projects: [
          { id: scratchId, title: "Chats", workspaceRoot: scratch },
          { id: archivedId, title: "Old", workspaceRoot: archived, archived: true },
        ],
      });

      assert.deepEqual(yield* route(), noMatches);
      assert.lengthOf(seen, 0);
    }),
  );

  it.effect("never routes to a Chats project the migration left at the legacy root", () =>
    Effect.gen(function* () {
      const { root, folder } = yield* workspace;
      const legacy = yield* folder("scratch");
      const scratch = yield* folder("chats");

      const { route, seen } = yield* routerWith({
        baseDir: root,
        scratchRoot: scratch,
        projects: [{ id: scratchId, title: "No project", workspaceRoot: legacy }],
        reply: answering({ "No project": 0.9 }),
      });

      assert.deepEqual(yield* route(), noMatches);
      assert.lengthOf(seen, 0);
    }),
  );

  it.effect("sends one authorized request describing every candidate and routes to the match", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const alpha = yield* folder(
        "alpha-app",
        "# Alpha\n\n[![ci](https://x.test/b.svg)](https://x.test)\n\nAlpha is the **customer portal** for [billing](https://x.test) questions.\n",
      );

      const beta = yield* folder("beta-api");
      const scratch = yield* folder("chats");
      const archived = yield* folder("archived");

      const { route, seen, logs } = yield* routerWith({
        scratchRoot: scratch,
        projects: [
          { id: alphaId, title: "Alpha", workspaceRoot: alpha },
          { id: betaId, title: "Beta", workspaceRoot: beta, updatedAt: "2026-03-01T00:00:00.000Z" },
          { id: scratchId, title: "Chats", workspaceRoot: scratch },
          { id: archivedId, title: "Old", workspaceRoot: archived, archived: true },
        ],
        threads: [
          {
            projectId: alphaId,
            title: "Fix invoice totals",
            updatedAt: "2026-05-02T00:00:00.000Z",
          },
          {
            projectId: alphaId,
            title: "Child agent",
            updatedAt: "2026-06-30T00:00:00.000Z",
            subagent: true,
          },
          ...Array.from({ length: 7 }, (_, index) => ({
            projectId: alphaId,
            title: `Older ${index}`,
            updatedAt: `2026-04-0${index + 1}T00:00:00.000Z`,
          })),
        ],
        reply: answering({ Alpha: 0.93, Beta: 0.12 }),
      });

      const result = yield* route();

      assert.deepEqual(result, { matches: [{ projectId: alphaId, score: 0.93 }] });
      assert.lengthOf(seen, 1);

      const [request] = seen;

      assert.equal(request?.url, "https://api.typesafe.ai/v1/systemone");
      assert.equal(request?.authorization, `Bearer ${KEY}`);
      // A followed redirect would carry the key to another origin.
      assert.equal(request?.redirect, "error");
      assert.isFalse(request?.tracePropagation);
      assert.equal(request?.sent.model, "jev-latest");
      assert.equal(request?.sent.state.message, MESSAGE);

      assert.deepEqual(
        Object.values(request?.sent.state.projects ?? {}).map((project) => project.title),
        ["Alpha", "Beta"],
      );

      assert.deepEqual(request?.sent.state.projects["p0"], {
        title: "Alpha",
        folder: "alpha-app",
        recentThreads: ["Fix invoice totals", "Older 6", "Older 5", "Older 4", "Older 3"],
        about: "Alpha is the customer portal for billing questions.",
      });

      assert.deepEqual(request?.sent.state.projects["p1"], {
        title: "Beta",
        folder: "beta-api",
        recentThreads: [],
      });

      assert.deepEqual(request?.sent.questions["p1"], {
        type: "noul",
        instructions: "The message in `message` is about the project described in `projects.p1`.",
      });
      assert.deepEqual(Object.keys(request?.sent.questions ?? {}), ["p0", "p1"]);
      assert.lengthOf(logs, 0);
      assertNoLeak([result]);
    }),
  );

  it.effect("describes only the most recently active projects, with long text cut short", () =>
    Effect.gen(function* () {
      const projects = Array.from({ length: 30 }, (_, index) => ({
        id: ProjectId.make(`project-${index}`),
        title: `Project ${index} ${"x".repeat(200)}`,
        workspaceRoot: `/nowhere/${String(index).padStart(2, "0")}-${"y".repeat(200)}`,
        updatedAt: `2026-01-01T00:${String(index).padStart(2, "0")}:00.000Z`,
      }));

      const { route, seen } = yield* routerWith({
        projects,
        threads: [
          {
            projectId: projects[0]!.id,
            title: "z".repeat(300),
            updatedAt: "2026-02-01T00:00:00.000Z",
          },
        ],
        reply: answering({}),
      });

      assert.deepEqual(yield* route(), noMatches);

      const described = Object.values(seen[0]?.sent.state.projects ?? {});

      assert.lengthOf(described, 24);
      assert.lengthOf(Object.keys(seen[0]?.sent.questions ?? {}), 24);
      // Project 0 has the newest thread; then the newest project updates win, so 1 through 6 drop out.
      assert.deepEqual(
        described.map((project) => project.title.split(" ")[1]),
        ["0", ...Array.from({ length: 23 }, (_, index) => String(29 - index))],
      );

      for (const project of described) {
        assert.isAtMost(project.title.length, 80);
        assert.isAtMost(project.folder.length, 60);
        assert.isTrue(project.title.endsWith("…"));
      }

      assert.isAtMost(described[0]?.recentThreads[0]?.length ?? 0, 80);
    }),
  );

  it.effect("describes a sub-project by its path, and a top-level project as before", () =>
    Effect.gen(function* () {
      const { route, seen } = yield* routerWith({
        projects: [
          { id: collegeId, title: "College", workspaceRoot: "/nowhere/college" },
          {
            id: co510Id,
            title: "CO510",
            workspaceRoot: "/nowhere/college/co510",
            parentProjectId: collegeId,
          },
          {
            id: assignment2Id,
            title: "Assignment 2",
            workspaceRoot: "/nowhere/college/co510/assignment-2",
            parentProjectId: co510Id,
          },
        ],
        reply: answering({ CO510: 0.9, College: 0.8 }),
      });

      assert.deepEqual(yield* route(), { matches: [{ projectId: co510Id, score: 0.9 }] });

      assert.deepEqual(Object.values(seen[0]?.sent.state.projects ?? {}), [
        { title: "College", folder: "college", recentThreads: [] },
        { title: "CO510", path: "College / CO510", folder: "co510", recentThreads: [] },
        {
          title: "Assignment 2",
          path: "College / CO510 / Assignment 2",
          folder: "assignment-2",
          recentThreads: [],
        },
      ]);
    }),
  );

  it.effect(
    "clips a deep path from the top level, keeping the projects nearest the sub-project",
    () =>
      Effect.gen(function* () {
        const level = (index: number) => `Level ${index} of the nested tree`;
        const levelId = (index: number) => ProjectId.make(`project:level-${index}`);

        const levelProject = (index: number) => ({
          id: levelId(index),
          title: level(index),
          workspaceRoot: `/nowhere/level-${index}`,
        });

        const { route, seen } = yield* routerWith({
          projects: [
            levelProject(0),
            ...[1, 2, 3, 4, 5, 6].map((index) => ({
              ...levelProject(index),
              parentProjectId: levelId(index - 1),
            })),
          ],
          reply: answering({}),
        });

        yield* route();

        const deepest = Object.values(seen[0]?.sent.state.projects ?? {}).find(
          (project) => project.title === level(6),
        );

        assert.equal(deepest?.path, `… / ${[2, 3, 4, 5, 6].map(level).join(" / ")}`);
      }),
  );

  const idleCollegeWithBusyCourse = (courseArchived: boolean) =>
    routerWith({
      projects: [
        {
          id: collegeId,
          title: "College",
          workspaceRoot: "/nowhere/college",
          updatedAt: "2025-01-01T00:00:00.000Z",
        },
        {
          id: co510Id,
          title: "CO510",
          workspaceRoot: "/nowhere/college/co510",
          parentProjectId: collegeId,
          archived: courseArchived,
          updatedAt: "2025-01-01T00:00:00.000Z",
        },
        ...Array.from({ length: 28 }, (_, index) => ({
          id: ProjectId.make(`project-${index}`),
          title: `Project ${index}`,
          workspaceRoot: `/nowhere/${index}`,
          updatedAt: `2026-01-01T00:${String(index).padStart(2, "0")}:00.000Z`,
        })),
      ],
      threads: [{ projectId: co510Id, title: "Week 3 lab", updatedAt: "2026-02-01T00:00:00.000Z" }],
      reply: answering({}),
    });

  it.effect(
    "keeps an idle project among the candidates while a sub-project inside it is active",
    () =>
      Effect.gen(function* () {
        const { route, seen } = yield* idleCollegeWithBusyCourse(false);

        yield* route();

        const titles = Object.values(seen[0]?.sent.state.projects ?? {}).map(
          (project) => project.title,
        );

        assert.lengthOf(titles, 24);
        assert.includeMembers(titles, ["College", "CO510"]);
      }),
  );

  it.effect("never lets an archived sub-project keep its parent among the candidates", () =>
    Effect.gen(function* () {
      const { route, seen } = yield* idleCollegeWithBusyCourse(true);

      yield* route();

      const titles = Object.values(seen[0]?.sent.state.projects ?? {}).map(
        (project) => project.title,
      );

      assert.lengthOf(titles, 24);
      assert.notInclude(titles, "College");
      assert.notInclude(titles, "CO510");
    }),
  );

  it.effect("returns only the top-scoring project when several clear the threshold", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { route } = yield* routerWith({
        projects: [
          { id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") },
          { id: betaId, title: "Beta", workspaceRoot: yield* folder("b") },
          { id: gammaId, title: "Gamma", workspaceRoot: yield* folder("c") },
          { id: archivedId, title: "Delta", workspaceRoot: yield* folder("d") },
        ],
        reply: answering({ Alpha: 0.7, Beta: 0.95, Gamma: 0.69 }),
      });

      // Delta is never answered, which counts as no match.
      assert.deepEqual(yield* route(), { matches: [{ projectId: betaId, score: 0.95 }] });
    }),
  );

  it.effect("breaks a tie on the top score toward the more recently active project", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { route } = yield* routerWith({
        projects: [
          { id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") },
          {
            id: betaId,
            title: "Beta",
            workspaceRoot: yield* folder("b"),
            updatedAt: "2026-03-01T00:00:00.000Z",
          },
          { id: gammaId, title: "Gamma", workspaceRoot: yield* folder("c") },
        ],
        reply: answering({ Alpha: 0.9, Beta: 0.9, Gamma: 0.8 }),
      });

      assert.deepEqual(yield* route(), { matches: [{ projectId: betaId, score: 0.9 }] });
    }),
  );

  it.effect("returns no matches, and no skip reason, when nothing scores high enough", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { route, seen } = yield* routerWith({
        projects: [{ id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") }],
        reply: answering({ Alpha: 0.4 }),
      });

      assert.deepEqual(yield* route(), noMatches);
      assert.lengthOf(seen, 1);
    }),
  );

  it.effect("rereads a README only when its mtime or size changed", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const first = "Alpha alpha alpha alpha alpha.";
      const second = "Bravo bravo bravo bravo bravo.";
      const alpha = yield* folder("a", first);
      const readme = path.join(alpha, "README.md");
      const touch = (seconds: number) => fileSystem.utimes(readme, seconds, seconds);

      yield* touch(1_000);

      const { route, seen } = yield* routerWith({
        projects: [{ id: alphaId, title: "Alpha", workspaceRoot: alpha }],
        reply: answering({}),
      });

      const about = () => seen.at(-1)?.sent.state.projects["p0"]?.about;

      yield* route();
      assert.equal(about(), first);

      yield* fileSystem.writeFileString(readme, second);
      yield* touch(1_000);
      yield* route();
      assert.equal(about(), first);

      yield* touch(2_000);
      yield* route();
      assert.equal(about(), second);
    }),
  );

  it.effect("skips a README that is missing, huge, or has no prose", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { route, seen } = yield* routerWith({
        projects: [
          { id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") },
          {
            id: betaId,
            title: "Beta",
            workspaceRoot: yield* folder("b", `# T\n\n${"x".repeat(200_000)}`),
          },
          {
            id: gammaId,
            title: "Gamma",
            workspaceRoot: yield* folder("c", "# Only a heading\n\n- a list\n"),
          },
        ],
        reply: answering({}),
      });

      yield* route();
      assert.deepEqual(
        Object.values(seen[0]?.sent.state.projects ?? {}).map((project) => project.about),
        [undefined, undefined, undefined],
      );
    }),
  );

  it.effect("gives up after the time limit and sends the message as a chat", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const asked = yield* Deferred.make<void>();

      const { route, seen, logs } = yield* routerWith({
        projects: [{ id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") }],
        reply: () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
      });

      const fiber = yield* Effect.forkChild(route());

      // The README read is real I/O, so wait for the call before moving the clock.
      yield* Deferred.await(asked);
      yield* TestClock.adjust("5 seconds");

      const result = yield* Fiber.join(fiber);

      assert.deepEqual(result, { matches: [], skipped: "unavailable" });
      assert.lengthOf(seen, 1);
      assert.lengthOf(logs, 1);
      assertNoLeak([result, ...logs]);
    }),
  );

  it.effect("gives up after the time limit when the projects can't be read in time", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { route, seen } = yield* routerWith({
        projects: [{ id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") }],
        threadsHang: true,
      });

      const fiber = yield* Effect.forkChild(route());

      yield* TestClock.adjust("5 seconds");

      assert.deepEqual(yield* Fiber.join(fiber), { matches: [], skipped: "unavailable" });
      assert.lengthOf(seen, 0);
    }),
  );

  it.effect.each([
    { name: "a reply that is not JSON", respond: () => new Response("<html>nope</html>") },
    { name: "a reply of the wrong shape", respond: () => Response.json({ answers: "none" }) },
    { name: "a server error", respond: () => new Response(`${KEY} ${MESSAGE}`, { status: 503 }) },
    { name: "a rate limit", respond: () => new Response("slow down", { status: 429 }) },
  ])("treats $name as unavailable without leaking", ({ respond }) =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { route, logs } = yield* routerWith({
        projects: [{ id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") }],
        reply: (request) => Effect.succeed(HttpClientResponse.fromWeb(request, respond())),
      });

      const result = yield* route();

      assert.deepEqual(result, { matches: [], skipped: "unavailable" });
      assert.lengthOf(logs, 1);
      assertNoLeak([result, ...logs]);
    }),
  );

  it.effect("treats a transport failure as unavailable without leaking", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { route, logs } = yield* routerWith({
        projects: [{ id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") }],
        reply: (request) =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause: new Error(`connect failed for ${KEY}`),
              }),
            }),
          ),
      });

      const result = yield* route();

      assert.deepEqual(result, { matches: [], skipped: "unavailable" });
      assert.lengthOf(logs, 1);
      assertNoLeak([result, ...logs]);
    }),
  );

  it.effect("treats a defect as unavailable without leaking", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { route, logs } = yield* routerWith({
        projects: [{ id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") }],
        reply: () => Effect.die(new Error(`boom ${KEY} ${MESSAGE}`)),
      });

      const result = yield* route();

      assert.deepEqual(result, { matches: [], skipped: "unavailable" });
      assert.lengthOf(logs, 1);
      assertNoLeak([result, ...logs]);
    }),
  );

  it.effect.each([401, 403] as const)("reports a rejected key for a %s", (status) =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { route, seen, logs } = yield* routerWith({
        projects: [{ id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") }],
        reply: (request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(`bad key ${KEY}`, { status })),
          ),
      });

      const result = yield* route();

      assert.deepEqual(result, { matches: [], skipped: "keyRejected" });
      assert.lengthOf(seen, 1);
      assert.lengthOf(logs, 1);
      assertNoLeak([result, ...logs]);
    }),
  );

  it.effect("lists the projects a message could go to, the same ones route describes", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;
      const scratch = yield* folder("chats");

      const { router, seen } = yield* routerWith({
        scratchRoot: scratch,
        projects: [
          { id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") },
          {
            id: betaId,
            title: "Beta",
            workspaceRoot: yield* folder("b"),
            updatedAt: "2026-03-01T00:00:00.000Z",
          },
          { id: scratchId, title: "Chats", workspaceRoot: scratch },
        ],
        reply: answering({}),
      });

      const candidates = yield* router.candidates;

      assert.deepEqual(
        candidates.map((candidate) => candidate.projectId),
        [betaId, alphaId],
      );
      assert.lengthOf(seen, 0);
    }),
  );

  it.effect("scores every answered candidate, best first, with no threshold", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { router, seen } = yield* routerWith({
        projects: [
          { id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") },
          { id: betaId, title: "Beta", workspaceRoot: yield* folder("b") },
          { id: gammaId, title: "Gamma", workspaceRoot: yield* folder("c") },
          { id: archivedId, title: "Delta", workspaceRoot: yield* folder("d") },
        ],
        reply: answering({ Alpha: 0.2, Beta: 0.95, Gamma: 0.69 }),
      });

      const candidates = yield* router.candidates;
      const scores = yield* router.score("another message", Redacted.make(KEY), candidates);

      assert.deepEqual(scores, [
        { projectId: betaId, score: 0.95 },
        { projectId: gammaId, score: 0.69 },
        { projectId: alphaId, score: 0.2 },
      ]);
      assert.lengthOf(seen, 1);
      assert.equal(seen[0]?.sent.state.message, "another message");
      assert.equal(seen[0]?.authorization, `Bearer ${KEY}`);
    }),
  );

  it.effect("scores nothing without asking when there are no candidates", () =>
    Effect.gen(function* () {
      const { router, seen } = yield* routerWith({ reply: answering({}) });

      assert.deepEqual(yield* router.score(MESSAGE, Redacted.make(KEY), []), []);
      assert.lengthOf(seen, 0);
    }),
  );

  it.effect("fails a score with the reason Jev could not answer", () =>
    Effect.gen(function* () {
      const { folder } = yield* workspace;

      const { router } = yield* routerWith({
        projects: [{ id: alphaId, title: "Alpha", workspaceRoot: yield* folder("a") }],
        reply: (request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 401 }))),
      });

      const candidates = yield* router.candidates;
      const error = yield* Effect.flip(router.score(MESSAGE, Redacted.make(KEY), candidates));

      assert.equal(error.reason, "keyRejected");
    }),
  );
});
