import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProjectUpdatePayload } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerTest = RuntimeLayer.layerProjectService.pipe(
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(
    Layer.succeed(WorkspacePaths.WorkspacePaths, {
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
      resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
        Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
    }),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-nesting-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const decodeUpdatePayload = Schema.decodeEffect(ProjectUpdatePayload);

const school = Effect.fn("ProjectNestingTest.school")(function* (prefix: string) {
  const service = yield* ProjectService.ProjectService;
  let commands = 0;
  const commandId = () => CommandId.make(`${prefix}:command:${++commands}`);

  const create = (title: string, parentProjectId?: ProjectId | null) => {
    const projectId = ProjectId.make(`${prefix}:${title.toLowerCase().replaceAll(" ", "-")}`);

    const input = {
      commandId: commandId(),
      projectId,
      title,
      workspaceRoot: `/work/${projectId}`,
    };

    return service
      .create(parentProjectId === undefined ? input : { ...input, parentProjectId })
      .pipe(Effect.as(projectId));
  };

  const update = (
    projectId: ProjectId,
    change: Omit<ProjectService.ProjectUpdateInput, "commandId" | "projectId">,
    id = commandId(),
  ) => service.update({ ...change, commandId: id, projectId });

  const refusal = <A>(effect: Effect.Effect<A, ProjectService.ProjectServiceError>) =>
    effect.pipe(
      Effect.flip,
      Effect.map((error) => `${error._tag}: ${error.message}`),
    );

  const read = (projectId: ProjectId) =>
    service.getById(projectId).pipe(Effect.map(Option.getOrThrow));

  const parentOf = (projectId: ProjectId) =>
    read(projectId).pipe(Effect.map((project) => project.parentProjectId));

  const archivedAt = (projectId: ProjectId) =>
    read(projectId).pipe(Effect.map((project) => project.archivedAt));

  const college = yield* create("College");
  const co510 = yield* create("CO510", college);
  const assignment = yield* create("Assignment 2", co510);
  const co520 = yield* create("CO520");

  return {
    service,
    commandId,
    create,
    update,
    refusal,
    parentOf,
    archivedAt,
    college,
    co510,
    assignment,
    co520,
  };
});

it.layer(layerTest)("ProjectService nesting", (it) => {
  it.effect("nests, moves and un-nests projects and refuses parents that can't hold them", () =>
    Effect.gen(function* () {
      const { service, create, update, refusal, parentOf, college, co510, assignment, co520 } =
        yield* school("move");

      assert.strictEqual(yield* parentOf(college), null);
      assert.strictEqual(yield* parentOf(co510), college);
      assert.strictEqual(yield* parentOf(assignment), co510);

      yield* update(co520, { parentProjectId: college });
      assert.strictEqual(yield* parentOf(co520), college);
      const shells = yield* service.listShells({ projectIds: [college, co510, co520] });
      assert.deepStrictEqual(
        new Map(shells.map((shell) => [shell.title, shell.parentProjectId])),
        new Map([
          ["College", null],
          ["CO510", college],
          ["CO520", college],
        ]),
      );

      yield* update(assignment, { parentProjectId: co520 });
      assert.strictEqual(yield* parentOf(assignment), co520);
      yield* update(assignment, { parentProjectId: co510, title: "Assignment 2" });
      // Setting the parent it already has changes nothing.
      yield* update(assignment, { parentProjectId: co510 });
      assert.strictEqual(yield* parentOf(assignment), co510);

      // A client's padded id decodes to the project's own id.
      const padded = yield* decodeUpdatePayload({
        parentProjectId: `  ${co520}  `,
      });

      yield* update(assignment, padded);
      assert.strictEqual(yield* parentOf(assignment), co520);

      assert.strictEqual(
        yield* refusal(update(college, { parentProjectId: college })),
        "ProjectInvalidError: College can't go inside itself.",
      );
      assert.strictEqual(
        yield* refusal(update(college, { parentProjectId: assignment })),
        "ProjectInvalidError: Assignment 2 is inside College, so College can't go inside it.",
      );
      assert.strictEqual(
        yield* refusal(update(co510, { parentProjectId: ProjectId.make("move:nowhere") })),
        "ProjectInvalidError: Project move:nowhere doesn't exist, so CO510 can't go inside it.",
      );

      // A into B, then B into A.
      yield* update(co520, { parentProjectId: co510 });
      assert.strictEqual(
        yield* refusal(update(co510, { parentProjectId: co520 })),
        "ProjectInvalidError: CO520 is inside CO510, so CO510 can't go inside it.",
      );

      yield* update(co520, { parentProjectId: null });
      assert.strictEqual(yield* parentOf(co520), null);

      const gone = yield* create("Gone");
      yield* service.delete({ commandId: CommandId.make("move:delete-gone"), projectId: gone });
      assert.strictEqual(
        yield* refusal(update(co520, { parentProjectId: gone })),
        "ProjectInvalidError: Project move:gone doesn't exist, so CO520 can't go inside it.",
      );

      const co530 = yield* create("CO530", college);
      assert.strictEqual(yield* parentOf(co530), college);
      assert.strictEqual(
        yield* refusal(create("CO540", ProjectId.make("move:nowhere"))),
        "ProjectInvalidError: Project move:nowhere doesn't exist, so CO540 can't go inside it.",
      );
      assert.isTrue(Option.isNone(yield* service.getById(ProjectId.make("move:co540"))));
      // A null parent on create is a top-level project.
      assert.strictEqual(yield* parentOf(yield* create("CO550", null)), null);

      yield* update(co520, { archived: true });
      assert.strictEqual(
        yield* refusal(update(co530, { parentProjectId: co520 })),
        "ProjectInvalidError: CO520 is archived. Unarchive it first.",
      );
      // An archived project may still move.
      yield* update(co520, { parentProjectId: college });
      assert.strictEqual(yield* parentOf(co520), college);
    }),
  );

  it.effect("lets only one of two opposite moves made at once through", () =>
    Effect.gen(function* () {
      const { update, parentOf, co510, co520 } = yield* school("race");

      const outcomes = yield* Effect.all(
        [
          update(co510, { parentProjectId: co520 }).pipe(Effect.result),
          update(co520, { parentProjectId: co510 }).pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );

      const moved = outcomes.map((outcome) => Result.isSuccess(outcome));

      assert.deepStrictEqual(moved.toSorted(), [false, true]);
      assert.deepStrictEqual(
        [yield* parentOf(co510), yield* parentOf(co520)].filter((parent) => parent !== null),
        [moved[0] ? co520 : co510],
      );
    }),
  );

  it.effect("stops listing a repository it found once that folder becomes its sub-project", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "nesting-found-" });

      const co510Root = path.join(root, "co510");
      const co520Root = path.join(root, "co520");
      const library = path.join(root, "library");

      for (const repository of [co510Root, co520Root, library]) {
        yield* fileSystem.makeDirectory(path.join(repository, ".git"), { recursive: true });
      }

      const create = (title: string, workspaceRoot: string, parentProjectId?: ProjectId) => {
        const projectId = ProjectId.make(`found:${title.toLowerCase()}`);
        const input = { commandId: CommandId.make(`${projectId}:create`), projectId, title };

        return service
          .create(
            parentProjectId === undefined
              ? { ...input, workspaceRoot }
              : { ...input, workspaceRoot, parentProjectId },
          )
          .pipe(Effect.as(projectId));
      };

      const foldersOf = (projectId: ProjectId) =>
        service
          .getById(projectId)
          .pipe(
            Effect.map((project) =>
              (Option.getOrThrow(project).trackedFolders ?? []).map((folder) => folder.path),
            ),
          );

      const college = yield* create("College", root);
      assert.sameMembers(yield* foldersOf(college), [co510Root, co520Root, library]);

      yield* create("CO510", co510Root, college);
      assert.sameMembers(yield* foldersOf(college), [co520Root, library]);

      const co520 = yield* create("CO520", co520Root);
      yield* service.update({
        commandId: CommandId.make("found:co520:move"),
        projectId: co520,
        parentProjectId: college,
      });
      assert.sameMembers(yield* foldersOf(college), [library]);

      const synced = yield* Queue.unbounded<void>();

      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);

            if (span.name === "ProjectService.syncFolders") Queue.offerUnsafe(synced, undefined);
          };

          return span;
        },
      });

      yield* TestClock.adjust("1 minute");
      yield* service.getById(college).pipe(Effect.withTracer(tracer));
      yield* Queue.take(synced);
      assert.sameMembers(yield* foldersOf(college), [library]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps Chats out of the tree", () =>
    Effect.gen(function* () {
      const { service, create, update, refusal, college } = yield* school("chats");
      const path = yield* Path.Path;
      const chats = ProjectId.make("chats:chats");
      yield* service.create({
        commandId: CommandId.make("chats:create"),
        projectId: chats,
        title: "Chats",
        workspaceRoot: path.join((yield* ServerConfig.ServerConfig).baseDir, "chats"),
      });

      assert.strictEqual(
        yield* refusal(update(college, { parentProjectId: chats })),
        "ProjectInvalidError: Projects can't go inside Chats.",
      );
      assert.strictEqual(
        yield* refusal(create("Homework", chats)),
        "ProjectInvalidError: Projects can't go inside Chats.",
      );
      assert.strictEqual(
        yield* refusal(update(chats, { parentProjectId: college })),
        "ProjectInvalidError: Chats can't go inside another project.",
      );
    }),
  );

  it.effect("archives a project's sub-projects with it and restores only what it took", () =>
    Effect.gen(function* () {
      const { update, refusal, archivedAt, commandId, college, co510, assignment, co520 } =
        yield* school("archive");

      yield* update(co520, { parentProjectId: college });

      const earlier = "2026-12-01T09:00:00.000Z";
      const later = "2026-12-06T09:00:00.000Z";
      yield* TestClock.setTime(Date.parse(earlier));
      yield* update(co520, { archived: true });
      yield* TestClock.setTime(Date.parse(later));
      const archive = commandId();
      yield* update(college, { archived: true }, archive);

      const archiveTimes = Effect.forEach([college, co510, assignment, co520], archivedAt);
      assert.deepStrictEqual(yield* archiveTimes, [later, later, later, earlier]);
      // A retry of the same archive converges on the same state.
      yield* update(college, { archived: true }, archive);
      assert.deepStrictEqual(yield* archiveTimes, [later, later, later, earlier]);

      assert.strictEqual(
        yield* refusal(update(co510, { archived: false })),
        "ProjectInvalidError: Unarchive College first, or move it out.",
      );
      assert.strictEqual(yield* archivedAt(co510), later);

      yield* update(college, { archived: false });
      assert.deepStrictEqual(yield* archiveTimes, [null, null, null, earlier]);

      // Moving out of an archived parent lets a sub-project come back on its own.
      yield* update(college, { archived: true });
      yield* update(co510, { archived: false, parentProjectId: null });
      assert.deepStrictEqual(yield* archiveTimes, [later, null, null, earlier]);
    }),
  );

  it.effect("keeps sub-projects archived when unarchiving their parent fails", () =>
    Effect.gen(function* () {
      const { update, refusal, archivedAt, commandId, college, co510, assignment, co520 } =
        yield* school("unarchive-fails");

      const archivedAtTime = "2026-12-06T09:00:00.000Z";
      yield* TestClock.setTime(Date.parse(archivedAtTime));
      yield* update(college, { archived: true });
      const archiveTimes = Effect.forEach([college, co510, assignment], archivedAt);

      // CO520 already owns the folder, so College's unarchive is refused.
      const unarchive = commandId();

      const failing = update(
        college,
        { archived: false, workspaceRoot: `/work/${co520}` },
        unarchive,
      );

      const conflict = `ProjectConflictError: Workspace /work/${co520} already belongs to project ${co520}.`;
      assert.strictEqual(yield* refusal(failing), conflict);
      assert.deepStrictEqual(yield* archiveTimes, [archivedAtTime, archivedAtTime, archivedAtTime]);

      // A retry of the same command comes to the same answer and leaves the same state.
      assert.strictEqual(yield* refusal(failing), conflict);
      assert.deepStrictEqual(yield* archiveTimes, [archivedAtTime, archivedAtTime, archivedAtTime]);

      yield* update(college, { archived: false });
      assert.deepStrictEqual(yield* archiveTimes, [null, null, null]);
    }),
  );

  it.effect("refuses to delete a project while it has sub-projects", () =>
    Effect.gen(function* () {
      const { service, update, refusal, college, co510, assignment, co520 } =
        yield* school("delete");

      yield* update(co520, { parentProjectId: college, archived: true });

      const remove = (projectId: ProjectId, force?: boolean) =>
        service.delete(
          force === undefined
            ? { commandId: CommandId.make(`delete:${projectId}`), projectId }
            : { commandId: CommandId.make(`delete:${projectId}:${force}`), projectId, force },
        );

      assert.strictEqual(
        yield* refusal(remove(college)),
        "ProjectInvalidError: College has sub-projects. Move or delete them first.",
      );
      assert.strictEqual(
        yield* refusal(remove(college, true)),
        "ProjectInvalidError: College has sub-projects. Move or delete them first.",
      );
      assert.strictEqual(
        yield* refusal(remove(co510, true)),
        "ProjectInvalidError: CO510 has sub-projects. Move or delete them first.",
      );

      yield* remove(assignment);
      yield* remove(co510);
      // An archived sub-project still counts.
      assert.strictEqual(
        yield* refusal(remove(college)),
        "ProjectInvalidError: College has sub-projects. Move or delete them first.",
      );
      yield* update(co520, { parentProjectId: null });
      assert.isNotNull((yield* remove(college)).deletedAt);
    }),
  );
});
