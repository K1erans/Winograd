import {
  isListedThreadLineage,
  type ProjectId,
  type ProjectRouteInput,
  type ProjectRouteMatch,
  type ProjectRouteResult,
  type ProjectRouteSkipReason,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { clipPathLabel } from "@t3tools/provider-core/server/runtimeInstructions";
import { buildProjectTree } from "@t3tools/shared/projectTree";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Decision from "effect/ai/Decision";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as TypeSafeDecisionModel from "./TypeSafeDecisionModel.ts";

const MAX_ROUTE_CANDIDATES = 24;
const ROUTE_MATCH_THRESHOLD = 0.7;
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

interface Candidate {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly path: string | undefined;
  readonly recentThreads: ReadonlyArray<string>;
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
  }
>()("wino/project/ProjectRouter") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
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

  const gatherCandidates = Effect.gen(function* () {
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
          candidate: {
            projectId: shell.id,
            workspaceRoot: shell.workspaceRoot,
            title: shell.title,
            path: tree.parentOf(shell.id) === undefined ? undefined : tree.pathLabel(shell.id),
            recentThreads: recent
              .slice(0, MAX_RECENT_THREADS)
              .map((thread) => clip(thread.title, MAX_THREAD_TITLE_LENGTH))
              .filter((title) => title !== ""),
          } satisfies Candidate,
        };
      });

    // A project is as active as the busiest listed project inside it, so a busy sub-project keeps its parent in.
    const activityById = new Map(
      listed.map(({ activity, candidate }) => [candidate.projectId, activity]),
    );

    const ranked = listed
      .map(({ candidate }) => ({
        candidate,
        activity: tree.subtreeMax(
          candidate.projectId,
          (project) => activityById.get(project.id) ?? Number.NEGATIVE_INFINITY,
        ),
      }))
      .toSorted((a, b) => b.activity - a.activity)
      .slice(0, MAX_ROUTE_CANDIDATES);

    return ranked.map(({ candidate }) => candidate);
  });

  const describe = (candidate: Candidate) =>
    readAbout(candidate.workspaceRoot).pipe(
      Effect.map((about): ProjectDescription => ({
        title: clip(candidate.title, MAX_PROJECT_TITLE_LENGTH),
        ...(candidate.path === undefined
          ? undefined
          : { path: clipPathLabel(candidate.path.replace(/\s+/g, " ").trim()) }),
        folder: clip(path.basename(candidate.workspaceRoot), MAX_FOLDER_NAME_LENGTH),
        recentThreads: candidate.recentThreads,
        ...(about === undefined ? undefined : { about }),
      })),
    );

  const match = Effect.fn("ProjectRouter.match")(function* (
    message: string,
    apiKey: Redacted.Redacted<string>,
  ) {
    const candidates = yield* gatherCandidates;

    yield* Effect.annotateCurrentSpan({ "route.candidates": candidates.length });

    if (candidates.length === 0) return [];

    const descriptions = yield* Effect.forEach(candidates, describe, {
      concurrency: README_CONCURRENCY,
    });

    const keys = candidates.map((_, index) => `p${index}`);

    const definition = Decision.make({
      input: RouteInput,
      decisions: Object.fromEntries(
        keys.map((key) => [
          key,
          Decision.probability({
            instructions: `The message in \`message\` is about the project described in \`projects.${key}\`.`,
          }),
        ]),
      ),
    });

    const model = yield* TypeSafeDecisionModel.make({
      apiKey,
      model: TypeSafeDecisionModel.JEV_MODEL,
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));

    const { outcomes } = yield* model.decideSettled(definition, {
      input: {
        message,
        projects: Object.fromEntries(keys.map((key, index) => [key, descriptions[index]!])),
      },
    });

    return candidates
      .flatMap((candidate, index): ReadonlyArray<ProjectRouteMatch> => {
        const outcome = outcomes[keys[index]!];

        return outcome !== undefined &&
          Result.isSuccess(outcome) &&
          outcome.success.probability >= ROUTE_MATCH_THRESHOLD
          ? [{ projectId: candidate.projectId, score: outcome.success.probability }]
          : [];
      })
      .toSorted((a, b) => b.score - a.score)
      .slice(0, 1);
  });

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

  const route: ProjectRouter["Service"]["route"] = Effect.fn("ProjectRouter.route")(
    function* (input) {
      const settings = yield* settingsService.getSettings.pipe(Effect.option);

      if (Option.isNone(settings)) return yield* skipped("unavailable", "SettingsUnreadable");

      if (!settings.value.projectRouting.enabled) return yield* skipped("disabled");

      const key = yield* requireSettingsSecret(secrets, settings.value.projectRouting.apiKey).pipe(
        Effect.option,
      );

      if (Option.isNone(key) || key.value.trim() === "") return yield* skipped("missingKey");

      return yield* match(input.message, Redacted.make(key.value.trim())).pipe(
        Effect.timeoutOption(ROUTE_TIMEOUT),
        Effect.flatMap(
          Option.match({
            onNone: () => skipped("unavailable", "Timeout"),
            onSome: (matches) =>
              Effect.annotateCurrentSpan({ "route.matches": matches.length }).pipe(
                Effect.as({ matches } satisfies ProjectRouteResult),
              ),
          }),
        ),
        Effect.catchReason("AiError", "AuthenticationError", (reason) =>
          skipped("keyRejected", reason._tag),
        ),
        Effect.catch((error) =>
          skipped(
            "unavailable",
            Predicate.isTagged(error, "AiError") ? error.reason._tag : error._tag,
          ),
        ),
        Effect.catchDefect(() => skipped("unavailable", "Defect")),
      );
    },
  );

  return ProjectRouter.of({ route });
});

export const layer = Layer.effect(ProjectRouter, make);
