import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type {
  ProjectRouteInput,
  ProjectRouteMatch,
  ProjectRouteResult,
  ProjectRouteSkipReason,
} from "@t3tools/contracts/project";
import { clipPathLabel } from "@t3tools/provider-core/server/runtimeInstructions";
import { buildProjectTree } from "@t3tools/shared/projectTree";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Jev from "./Jev.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";

const ROUTE_TIMEOUT = Duration.seconds(4);

const MAX_RECENT_THREADS = 5;
const MAX_PROJECT_TITLE_LENGTH = 80;
const MAX_FOLDER_NAME_LENGTH = 60;
const MAX_THREAD_TITLE_LENGTH = 80;
const MAX_README_PARAGRAPH_LENGTH = 300;
const MIN_README_PARAGRAPH_LENGTH = 20;
const MAX_README_BYTES = 128 * 1024;
const README_FILE = "README.md";
const README_CONCURRENCY = 8;

const ProjectDescription = Schema.Struct({
  title: Schema.String,
  /** Titles from the top level down, for a project inside another. */
  path: Schema.optionalKey(Schema.String),
  folder: Schema.String,
  recentThreads: Schema.Array(Schema.String),
  about: Schema.optionalKey(Schema.String),
});

type ProjectDescription = typeof ProjectDescription.Type;

const RouteInput = Schema.Struct({
  message: Schema.String,
  projects: Schema.Record(Schema.String, ProjectDescription),
});

interface ListedProject {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly path: string | undefined;
  readonly recentThreads: ReadonlyArray<string>;
}

/** A project a message could go to, described the way Jev reads it. */
export interface RouteCandidate {
  readonly projectId: ProjectId;
  readonly description: ProjectDescription;
}

interface ReadmeEntry {
  readonly stamp: string;
  readonly about: string | undefined;
}

const clip = (text: string, limit: number) => {
  const flat = text.replace(/\s+/g, " ").trim();

  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`;
};

const NOT_PROSE = /^(#|```|~~~|\||---|===|>|[-*+]\s|\d+\.\s)/;

const firstProseParagraph = (readme: string) => {
  for (const paragraph of readme.split(/\r?\n\s*\r?\n/)) {
    const trimmed = paragraph.trim();

    if (trimmed === "" || NOT_PROSE.test(trimmed)) continue;

    const text = trimmed
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]*>/g, "")
      .replace(/[*`]/g, "")
      .replace(/\s+/g, " ")
      .trim();

    if (text.length >= MIN_README_PARAGRAPH_LENGTH) {
      return clip(text, MAX_README_PARAGRAPH_LENGTH);
    }
  }

  return undefined;
};

/** Asks Jev which of this environment's projects a New chat message is about. */
export class ProjectRouter extends Context.Service<
  ProjectRouter,
  {
    /** Never fails: a problem returns no matches and says why, and the message sends as a chat. */
    readonly route: (input: ProjectRouteInput) => Effect.Effect<ProjectRouteResult>;
    /** The most recently active projects outside Chats, at most one Jev call's worth. */
    readonly candidates: Effect.Effect<
      ReadonlyArray<RouteCandidate>,
      ProjectStore.ProjectStoreV2Error | ProjectionStore.ProjectionStoreV2Error
    >;
    /** How likely the message is about each candidate Jev answered for, best first. */
    readonly score: (
      message: string,
      apiKey: Redacted.Redacted<string>,
      candidates: ReadonlyArray<RouteCandidate>,
    ) => Effect.Effect<ReadonlyArray<ProjectRouteMatch>, Jev.JevCallError>;
  }
>()("wino/project/ProjectRouter") {}

const make = Effect.gen(function* () {
  const jev = yield* Jev.Jev;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readmes = yield* Ref.make(new Map<string, ReadmeEntry>());

  // One stat per route; the file is read again only when its mtime or size changed.
  const readAbout = Effect.fn("ProjectRouter.readAbout")(
    function* (workspaceRoot: string) {
      const file = path.join(workspaceRoot, README_FILE);
      const info = yield* fileSystem.stat(file);

      if (info.type !== "File" || Number(info.size) > MAX_README_BYTES) return undefined;

      const stamp = Option.match(info.mtime, {
        onNone: () => undefined,
        onSome: (mtime) => `${mtime.getTime()}:${info.size}`,
      });

      const cached = stamp === undefined ? undefined : (yield* Ref.get(readmes)).get(file);

      if (stamp !== undefined && cached?.stamp === stamp) return cached.about;

      const about = firstProseParagraph(yield* fileSystem.readFileString(file));

      if (stamp !== undefined) {
        yield* Ref.update(readmes, (current) => new Map(current).set(file, { stamp, about }));
      }

      return about;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const listProjects = Effect.gen(function* () {
    const shells = yield* projectStore.listShells();
    const scratchRoot = yield* managedFolders.scratchRoot;
    const threads = yield* projections.listActiveThreads();

    const threadsByProject = new Map<ProjectId, Array<(typeof threads)[number]>>();

    for (const thread of threads) {
      if (!isListedThreadLineage(thread.lineage) || thread.delegatedFrom != null) continue;
      const list = threadsByProject.get(thread.projectId);

      if (list === undefined) threadsByProject.set(thread.projectId, [thread]);
      else list.push(thread);
    }

    // A Chats project the migration could not re-root still sits at the legacy root.
    const systemRoots = [
      ...Option.toArray(scratchRoot),
      ManagedProjectFolders.legacyScratchFolderRoot(config.baseDir, path),
    ].map((root) => path.resolve(root));

    const tree = buildProjectTree(shells);

    const listed = shells
      .filter(
        (shell) =>
          shell.archivedAt == null && !systemRoots.includes(path.resolve(shell.workspaceRoot)),
      )
      .map((shell) => {
        const recent = (threadsByProject.get(shell.id) ?? []).toSorted(
          (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
        );

        const activity = recent[0]?.updatedAt ?? DateTime.makeUnsafe(shell.updatedAt);

        return {
          activity: DateTime.toEpochMillis(activity),
          project: {
            projectId: shell.id,
            workspaceRoot: shell.workspaceRoot,
            title: shell.title,
            path: tree.parentOf(shell.id) === undefined ? undefined : tree.pathLabel(shell.id),
            recentThreads: recent
              .slice(0, MAX_RECENT_THREADS)
              .map((thread) => clip(thread.title, MAX_THREAD_TITLE_LENGTH))
              .filter((title) => title !== ""),
          } satisfies ListedProject,
        };
      });

    // A project is as active as the busiest listed project inside it, so a busy sub-project keeps its parent in.
    const activityById = new Map(
      listed.map(({ activity, project }) => [project.projectId, activity]),
    );

    const ranked = listed
      .map(({ project }) => ({
        project,
        activity: tree.subtreeMax(
          project.projectId,
          (shell) => activityById.get(shell.id) ?? Number.NEGATIVE_INFINITY,
        ),
      }))
      .toSorted((a, b) => b.activity - a.activity)
      .slice(0, Jev.JEV_MAX_STATEMENTS);

    return ranked.map(({ project }) => project);
  });

  const describe = (project: ListedProject) =>
    readAbout(project.workspaceRoot).pipe(
      Effect.map((about): RouteCandidate => ({
        projectId: project.projectId,
        description: {
          title: clip(project.title, MAX_PROJECT_TITLE_LENGTH),
          ...(project.path === undefined
            ? undefined
            : { path: clipPathLabel(project.path.replace(/\s+/g, " ").trim()) }),
          folder: clip(path.basename(project.workspaceRoot), MAX_FOLDER_NAME_LENGTH),
          recentThreads: project.recentThreads,
          ...(about === undefined ? undefined : { about }),
        },
      })),
    );

  const candidates: ProjectRouter["Service"]["candidates"] = listProjects.pipe(
    Effect.flatMap((projects) =>
      Effect.forEach(projects, describe, { concurrency: README_CONCURRENCY }),
    ),
    Effect.withSpan("ProjectRouter.candidates"),
  );

  const score: ProjectRouter["Service"]["score"] = Effect.fn("ProjectRouter.score")(
    function* (message, apiKey, projects) {
      const asked = projects.slice(0, Jev.JEV_MAX_STATEMENTS);
      const keys = asked.map((_, index) => `p${index}`);

      const answers = yield* jev.ask({
        apiKey,
        input: RouteInput,
        value: {
          message,
          projects: Object.fromEntries(keys.map((key, index) => [key, asked[index]!.description])),
        },
        statements: keys.map((key) => ({
          key,
          instructions: `The message in \`message\` is about the project described in \`projects.${key}\`.`,
        })),
        timeout: ROUTE_TIMEOUT,
      });

      return asked
        .flatMap((candidate, index): ReadonlyArray<ProjectRouteMatch> => {
          const probability = answers.get(keys[index]!);

          return probability === undefined
            ? []
            : [{ projectId: candidate.projectId, score: probability }];
        })
        .toSorted((a, b) => b.score - a.score);
    },
  );

  const skipped = Effect.fn("ProjectRouter.skipped")(function* (
    reason: ProjectRouteSkipReason,
    category?: string,
  ) {
    yield* Effect.annotateCurrentSpan({ "route.skipped": reason });

    if (category !== undefined) {
      yield* Effect.logWarning("Project routing skipped").pipe(
        Effect.annotateLogs({ reason, category }),
      );
    }

    return { matches: [], skipped: reason } satisfies ProjectRouteResult;
  });

  const match = Effect.fn("ProjectRouter.match")(function* (
    message: string,
    apiKey: Redacted.Redacted<string>,
  ) {
    const listed = yield* candidates;

    yield* Effect.annotateCurrentSpan({ "route.candidates": listed.length });

    const matches = (yield* score(message, apiKey, listed))
      .filter((candidate) => candidate.score >= Jev.JEV_MATCH_THRESHOLD)
      .slice(0, 1);

    yield* Effect.annotateCurrentSpan({ "route.matches": matches.length });

    return { matches } satisfies ProjectRouteResult;
  });

  const route: ProjectRouter["Service"]["route"] = Effect.fn("ProjectRouter.route")(
    function* (input) {
      return yield* Jev.JevAccess.$match(yield* jev.access, {
        Skipped: ({ reason }) => skipped(reason),
        Ready: ({ apiKey }) =>
          match(input.message, apiKey).pipe(
            // Gathering candidates counts too: a send never waits longer than this for routing.
            Effect.timeoutOption(ROUTE_TIMEOUT),
            Effect.flatMap(
              Option.match({
                onNone: () => skipped("unavailable", "Timeout"),
                onSome: Effect.succeed,
              }),
            ),
            Effect.catchTags({
              JevCallError: (error) => skipped(error.reason, error.category),
            }),
            Effect.catch((error) => skipped("unavailable", error._tag)),
            Effect.catchDefect(() => skipped("unavailable", "Defect")),
          ),
      });
    },
  );

  return ProjectRouter.of({ route, candidates, score });
});

export const layer = Layer.effect(ProjectRouter, make);
