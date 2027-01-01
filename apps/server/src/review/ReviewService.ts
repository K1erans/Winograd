import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type {
  ReviewBranchCommitsInput,
  ReviewBranchCommitsResult,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffLineBreakdownInput,
  ReviewDiffLineBreakdownResult,
  ReviewDiffPreviewError,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
} from "@t3tools/contracts/review";
import { VcsRepositoryDetectionError, VcsUnsupportedOperationError } from "@t3tools/contracts/vcs";
import { changedFileKind, summarizeChangedFiles } from "@t3tools/shared/changedFileKind";
import { countPatchCommentLines } from "@t3tools/shared/commentLines";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as Predicate from "effect/Predicate";

const WORKSPACE_BOUND_SUBJECTS = {
  "ReviewService.getBranchCommits": "commit list",
  "ReviewService.getDiffPreview": "diff preview",
  "ReviewService.getDiffFileContents": "diff file contents",
  "ReviewService.getDiffLineBreakdown": "line breakdown",
} as const;

// Comment counting reads diff text. A code file with more changed lines than this is skipped,
// and the patch read stops near the byte budget; either marks the result partial.
const COMMENT_FILE_MAX_CHANGED_LINES = 5_000;
const COMMENT_PATCH_MAX_BYTES = 8 * 1024 * 1024;
const COMMENT_CACHE_CAPACITY = 16;

export class ReviewService extends Context.Service<
  ReviewService,
  {
    readonly getBranchCommits: (
      input: ReviewBranchCommitsInput,
    ) => Effect.Effect<ReviewBranchCommitsResult, ReviewDiffPreviewError>;
    readonly getDiffPreview: (
      input: ReviewDiffPreviewInput,
    ) => Effect.Effect<ReviewDiffPreviewResult, ReviewDiffPreviewError>;
    readonly getDiffFileContents: (
      input: ReviewDiffFileContentsInput,
    ) => Effect.Effect<ReviewDiffFileContentsResult, ReviewDiffPreviewError>;
    /** The branch-range comparison's lines by kind, with comment lines counted in code files. */
    readonly getDiffLineBreakdown: (
      input: ReviewDiffLineBreakdownInput,
    ) => Effect.Effect<ReviewDiffLineBreakdownResult, ReviewDiffPreviewError>;
  }
>()("wino/review/ReviewService") {}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;

  const canonicalizePath = (value: string) => {
    const resolvedPath = path.resolve(value);

    return fileSystem.realPath(resolvedPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Predicate.isTagged(cause.reason, "NotFound")
            ? Effect.succeed(resolvedPath)
            : Effect.fail(
                new VcsRepositoryDetectionError({
                  operation: "ReviewService.assertWorkspaceBoundCwd.canonicalizePath",
                  cwd: resolvedPath,
                  detail: "Failed to resolve a path while validating the review workspace.",
                  cause,
                }),
              ),
      }),
    );
  };

  const assertWorkspaceBoundCwd = Effect.fn("ReviewService.assertWorkspaceBoundCwd")(function* (
    operation: keyof typeof WORKSPACE_BOUND_SUBJECTS,
    cwd: string,
  ) {
    const [candidate, workspaceRoot] = yield* Effect.all([
      canonicalizePath(cwd),
      canonicalizePath(config.cwd),
    ]);

    if (
      KnownWorkspaces.isWithinRoot(path, candidate, workspaceRoot) ||
      (yield* knownWorkspaces.contains(candidate))
    ) {
      return;
    }

    return yield* new VcsRepositoryDetectionError({
      operation,
      cwd,
      detail: `Review ${WORKSPACE_BOUND_SUBJECTS[operation]} cwd must stay within the configured workspace root.`,
    });
  });

  const getBranchCommits: ReviewService["Service"]["getBranchCommits"] = Effect.fn(
    "ReviewService.getBranchCommits",
  )(function* (input) {
    yield* assertWorkspaceBoundCwd("ReviewService.getBranchCommits", input.cwd);

    const handle = yield* vcsRegistry.detect({ cwd: input.cwd, requestedKind: "auto" });

    if (!handle) return { commits: [], truncated: false };

    if (handle.kind !== "git") {
      return yield* new VcsUnsupportedOperationError({
        operation: "ReviewService.getBranchCommits",
        kind: handle.kind,
        detail: "Review commit lists require a Git repository.",
      });
    }

    return yield* git.getReviewBranchCommits(input);
  });

  const getDiffPreview: ReviewService["Service"]["getDiffPreview"] = Effect.fn(
    "ReviewService.getDiffPreview",
  )(function* (input) {
    yield* assertWorkspaceBoundCwd("ReviewService.getDiffPreview", input.cwd);

    const handle = yield* vcsRegistry.detect({ cwd: input.cwd, requestedKind: "auto" });

    if (!handle) {
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [],
      };
    }

    return yield* git.getReviewDiffPreview(input);
  });

  const getDiffFileContents: ReviewService["Service"]["getDiffFileContents"] = Effect.fn(
    "ReviewService.getDiffFileContents",
  )(function* (input) {
    yield* assertWorkspaceBoundCwd("ReviewService.getDiffFileContents", input.cwd);

    const handle = yield* vcsRegistry.detect({ cwd: input.cwd, requestedKind: "auto" });

    if (handle?.kind !== "git") {
      return yield* new VcsUnsupportedOperationError({
        operation: "ReviewService.getDiffFileContents",
        kind: handle?.kind ?? "unknown",
        detail: "Unchanged diff expansion currently requires a Git repository.",
      });
    }

    return yield* git.getReviewDiffFileContents(input);
  });

  // Keyed by the comparison's diffHash, which hashes per-file line counts, not contents.
  const commentCounts = new Map<
    string,
    Pick<ReviewDiffLineBreakdownResult, "comments" | "partial">
  >();

  const getDiffLineBreakdown: ReviewService["Service"]["getDiffLineBreakdown"] = Effect.fn(
    "ReviewService.getDiffLineBreakdown",
  )(function* (input) {
    yield* assertWorkspaceBoundCwd("ReviewService.getDiffLineBreakdown", input.cwd);
    const none = { additions: 0, deletions: 0 };

    const handle = yield* vcsRegistry.detect({ cwd: input.cwd, requestedKind: "auto" });

    if (!handle) return { kinds: null, comments: none, partial: false };

    if (handle.kind !== "git") {
      return yield* new VcsUnsupportedOperationError({
        operation: "ReviewService.getDiffLineBreakdown",
        kind: handle.kind,
        detail: "Line breakdowns require a Git repository.",
      });
    }

    const ignoreWhitespace = input.ignoreWhitespace === true;

    const previewInput = {
      cwd: input.cwd,
      ignoreWhitespace,
      metadataOnly: true,
      sourceKind: "branch-range",
    } as const;

    const preview = yield* git.getReviewDiffPreview(
      input.baseRef === undefined ? previewInput : { ...previewInput, baseRef: input.baseRef },
    );

    const source = preview.sources.find((candidate) => candidate.kind === "branch-range");

    if (!source?.files) return { kinds: null, comments: none, partial: source !== undefined };
    const kinds = summarizeChangedFiles(source.files);

    const key = [input.cwd, source.mergeBase, ignoreWhitespace, source.diffHash].join("\0");
    const cached = commentCounts.get(key);

    if (cached) return { kinds, ...cached };

    const codeFiles = source.files.filter(
      (file) => changedFileKind(file) === "code" && file.additions + file.deletions > 0,
    );

    const readable = codeFiles.filter(
      (file) => file.additions + file.deletions <= COMMENT_FILE_MAX_CHANGED_LINES,
    );

    const read = yield* git.readReviewCodePatch({
      cwd: input.cwd,
      mergeBase: source.mergeBase ?? "HEAD",
      files: readable,
      ignoreWhitespace,
      maxOutputBytes: COMMENT_PATCH_MAX_BYTES,
    });

    const counts = {
      comments: countPatchCommentLines(read.patch),
      partial: read.truncated || readable.length < codeFiles.length,
    };

    commentCounts.set(key, counts);

    if (commentCounts.size > COMMENT_CACHE_CAPACITY) {
      const oldest = commentCounts.keys().next().value;

      if (oldest !== undefined) commentCounts.delete(oldest);
    }

    return { kinds, ...counts };
  });

  return ReviewService.of({
    getBranchCommits,
    getDiffPreview,
    getDiffFileContents,
    getDiffLineBreakdown,
  });
});

export const layer = Layer.effect(ReviewService, make);
