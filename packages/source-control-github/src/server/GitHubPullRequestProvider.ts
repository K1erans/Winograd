import { SourceControlProviderKind } from "@t3tools/contracts";
import { removeAgentCredits } from "@t3tools/source-control-core/server/mergeMessage";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import type {
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestCheck,
  PullRequestReaction,
  PullRequestViewerPermissions,
} from "@t3tools/contracts";

import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import {
  PullRequestProviderError,
  type PullRequestProviderFailure,
  type ProviderChangeRequestActivity,
  type ProviderChangeRequestDetail,
  type PullRequestProviderApi,
  type ProviderRepositoryRef,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import type { GitHubCredentialSource } from "./GitHubCredentials.ts";
import type {
  GitHubRepositoryAccess,
  GitHubViewerAccess,
  GitHubWorkflowRunApproval,
} from "./gitHubPullRequestJson.ts";
import { definition } from "../shared/definition.ts";

/**
 * `review-requested:<viewer>` search rows include the viewer's team requests, which name no login,
 * so record the viewer as requested. Search rows only: the listing fallback cannot tell whether the
 * viewer belongs to a requested team.
 */
function withViewerRequested<T extends { readonly reviewRequestLogins: ReadonlyArray<string> }>(
  item: T,
  input: { readonly involvement: string; readonly viewer: string },
): T {
  const viewer = input.viewer.toLowerCase();

  return input.involvement === "reviewing" &&
    !item.reviewRequestLogins.some((login) => login.toLowerCase() === viewer)
    ? { ...item, reviewRequestLogins: [...item.reviewRequestLogins, input.viewer] }
    : item;
}

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge", "squash", "rebase"],
  deleteBranch: true,
  updateMethods: ["merge", "rebase"],
  search: true,
  reactions: true,
  mentions: true,
  referenceSigils: ["#"],
  viewedFiles: "host",
  review: {
    inlineComment: true,
    rangeComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true, searchCandidates: true },
  edit: { changeRequest: true, comment: true, maintainerEdits: true },
  stacks: true,
  stackActions: true,
  stackAutoMerge: true,
  labels: true,
  // Statuses and check runs land on the head commit itself and are read whole, so an empty list
  // after a push is CI that never started rather than a read that saw nothing.
  checksAlwaysReport: true,
  withheldFileDiff: true,
};

const UNAVAILABLE_REQUIREMENT = {
  missing:
    "No GitHub credential on the server. Set GH_TOKEN, or install the GitHub CLI (https://cli.github.com/) and run `gh auth login`.",
  unauthenticated:
    "GitHub has no working credential for this host. Run `gh auth login`, or check the account and hosts in Settings → Source control & issues.",
};

/**
 * Asking somebody else for a review needs write access, which is the one thing here an author
 * cannot do on their own pull request: GitHub shows an outside contributor the reviewer control
 * and refuses the request behind it.
 */
interface MutablePullRequestViewerPermissions {
  stackRebase?: boolean;
  actions: PullRequestViewerPermissions["actions"];
  comment: boolean;
  resolve: boolean;
  verdicts: PullRequestViewerPermissions["verdicts"];
  requestReviewers: boolean;
  updateMethods?: PullRequestViewerPermissions["updateMethods"];
  labels: boolean;
}

export function gitHubViewerPermissions(
  access: GitHubViewerAccess & Pick<GitHubRepositoryAccess, "autoMergeAllowed">,
): PullRequestViewerPermissions {
  const permissions: MutablePullRequestViewerPermissions = {
    actions: [
      ...(access.canDeleteBranch === true ? (["delete-branch"] as const) : []),
      // Keep disabling available if the repository has since turned auto-merge off.
      ...(access.canWrite
        ? ([
            "merge",
            ...(access.autoMergeAllowed && access.canMergeNow !== true
              ? (["enable-auto-merge"] as const)
              : []),
            "disable-auto-merge",
            "revert",
            "approve-workflows",
          ] as const)
        : []),
      ...(access.canUpdate ? (["ready", "draft", "close", "reopen"] as const) : []),
      ...(access.canUpdateBranch === true ? (["update-branch"] as const) : []),
    ],
    comment: true,
    resolve: access.canWrite || access.didAuthor,
    // Authors may comment on their own PRs, but GitHub rejects their approvals and change requests.
    verdicts: access.didAuthor ? (["comment"] as const) : CAPABILITIES.review.verdicts,
    requestReviewers: access.canWrite,
    labels: access.canTriage,
  };

  if (access.canWrite) permissions.stackRebase = true;

  if (access.canUpdateBranch === true) permissions.updateMethods = CAPABILITIES.updateMethods;

  return permissions;
}

function gitHubProviderFailure(
  error: GitHubPullRequestApi.GitHubPullRequestApiError,
): PullRequestProviderFailure {
  return Match.value(error).pipe(
    Match.tag("GitHubCliMissingError", () => ({ reason: "missing-tool" as const })),
    Match.tags({
      GitHubNotSignedInError: () => ({ reason: "unauthenticated" as const }),
      GitHubHostDisabledError: () => ({ reason: "unauthenticated" as const }),
      SettingsSecretUnresolvedError: () => ({ reason: "unauthenticated" as const }),
      GitHubApiAuthenticationError: () => ({ reason: "unauthenticated" as const }),
      GitHubApiRateLimitError: (rateLimit) =>
        rateLimit.retryAt === undefined
          ? { reason: "rate-limited" as const }
          : { reason: "rate-limited" as const, retryAt: rateLimit.retryAt },
      SourceControlRateLimitPausedError: (paused) => ({
        reason: "rate-limited" as const,
        retryAt: paused.retryAt,
      }),
      GitHubApiResponseError: (response) => ({
        reason:
          response.status === 403 ||
          (response.githubErrorTypes?.includes("FORBIDDEN") &&
            response.githubErrorTypes.every((type) => type === "FORBIDDEN" || type === "NOT_FOUND"))
            ? ("forbidden" as const)
            : ("failed" as const),
      }),
      GitHubApiNotFoundError: (notFound) =>
        notFound.credential === undefined || notFound.credential === "app"
          ? { reason: "not-found" as const }
          : {
              reason: "not-found" as const,
              accessHint: REPOSITORY_ACCESS_HINTS[notFound.credential],
            },
    }),
    Match.orElse(() => ({ reason: "failed" as const })),
  );
}

const REPOSITORY_ACCESS_HINTS: Record<Exclude<GitHubCredentialSource, "app">, string> = {
  settings:
    "Your saved GitHub token can't see it. Give it access, or change it in Settings → Source control & issues.",
  env: "The server's environment token can't see it. Give it access, or unset it.",
  gh: "Your gh login can't see it. Give it access, or save a token in Settings → Source control & issues.",
};

function withAvatar(
  actor: PullRequestActor | null,
  avatarsByLogin: ReadonlyMap<string, string>,
  host: string,
  botLogins?: ReadonlySet<string>,
): PullRequestActor | null {
  if (actor === null) return actor;

  if (botLogins?.has(actor.login)) actor = { ...actor, isBot: true };

  if (actor.avatarUrl !== null) return actor;
  const avatarUrl = avatarsByLogin.get(actor.login) ?? loginAvatarUrl(actor.login, host);

  return avatarUrl === null ? actor : { ...actor, avatarUrl };
}

const workflowRunIdOf = (url: string | null) =>
  url?.match(/\/actions\/runs\/(\d+)(?:\/|$)/)?.[1] ?? null;

function withWorkflowApprovals(
  checks: ReadonlyArray<PullRequestCheck>,
  runs: ReadonlyArray<GitHubWorkflowRunApproval>,
  unavailable: boolean,
): ReadonlyArray<PullRequestCheck> {
  const representedRunIds = new Set<number>();

  for (const check of checks) {
    if (check.status !== "action-required" || check.url === null) continue;
    const id = workflowRunIdOf(check.url);

    if (id !== null) representedRunIds.add(Number(id));
  }

  const approvalChecks = runs.flatMap((run): ReadonlyArray<PullRequestCheck> =>
    representedRunIds.has(run.id)
      ? []
      : [
          {
            name: run.name,
            status: "action-required",
            description: "A maintainer must approve this workflow before it can run.",
            url: run.url,
          },
        ],
  );

  return [
    ...checks,
    ...approvalChecks,
    ...(unavailable
      ? [
          {
            name: "Workflow approval status",
            status: "action-required" as const,
            description: "GitHub could not determine whether workflows are awaiting approval.",
            url: null,
            placeholder: true,
          },
        ]
      : []),
  ];
}

// GitHub adds a run's check runs only as its jobs start, so a queued run can have none yet.
function withUnfinishedWorkflowRuns(
  checks: ReadonlyArray<PullRequestCheck>,
  runs: ReadonlyArray<GitHubWorkflowRunApproval>,
): ReadonlyArray<PullRequestCheck> {
  const runningRunIds = new Set<number>();

  for (const check of checks) {
    if (check.status !== "pending" && check.status !== "action-required") continue;
    const id = workflowRunIdOf(check.url);

    if (id !== null) runningRunIds.add(Number(id));
  }

  return [
    ...checks,
    ...runs.flatMap((run): ReadonlyArray<PullRequestCheck> =>
      runningRunIds.has(run.id)
        ? []
        : [
            {
              name: run.name,
              status: "pending",
              description: "This workflow run has not finished.",
              url: run.url,
            },
          ],
    ),
  ];
}

/** App logins have no profile page; guessed avatar URLs 404. */
export function loginAvatarUrl(login: string, host: string): string | null {
  return /^[a-z0-9][a-z0-9-]{0,38}$/iu.test(login) ? `https://${host}/${login}.png?size=80` : null;
}

// Whether search covers a repository changes only when the repository is renamed or moved.
const SEARCH_COVERAGE_TTL = Duration.hours(1);
const SEARCH_COVERAGE_CAPACITY = 4096;
const SEARCH_COVERAGE_CONCURRENCY = 4;

/**
 * Whether GitHub search covers a repository. `cwd` only says where to ask, so equality ignores
 * it and `lookup`, and every checkout of a repository shares one answer.
 */
const EMPTY_WORKFLOW_RUN_APPROVALS: ReadonlyArray<GitHubWorkflowRunApproval> = [];

const isRateLimitOrPauseError = (error: GitHubPullRequestApi.GitHubPullRequestApiError): boolean =>
  Predicate.isTagged(error, "GitHubApiRateLimitError") ||
  Predicate.isTagged(error, "SourceControlRateLimitPausedError");

interface MutableCommitStats {
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

type RunPullRequestActionInput = Parameters<
  GitHubPullRequestApi.GitHubPullRequestApi["Service"]["runPullRequestAction"]
>[0];

type MutableRunPullRequestActionInput = {
  -readonly [K in keyof RunPullRequestActionInput]: RunPullRequestActionInput[K];
};

type UpdatePullRequestInput = Parameters<
  GitHubPullRequestApi.GitHubPullRequestApi["Service"]["updatePullRequest"]
>[0];

type MutableUpdatePullRequestInput = {
  -readonly [K in keyof UpdatePullRequestInput]: UpdatePullRequestInput[K];
};

class SearchCoverage implements Equal.Equal {
  readonly key: string;
  readonly lookup: Effect.Effect<boolean, GitHubPullRequestApi.GitHubPullRequestApiError>;

  constructor(
    host: string,
    repository: string,
    lookup: Effect.Effect<boolean, GitHubPullRequestApi.GitHubPullRequestApiError>,
  ) {
    this.key = `${host.toLowerCase()}\n${repository.trim().toLowerCase()}`;
    this.lookup = lookup;
  }

  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof SearchCoverage && that.key === this.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

const rendersEmpty = (body: string): boolean =>
  body.replace(/<!--[\s\S]*?-->/g, "").trim().length === 0;

export const make = Effect.gen(function* () {
  const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;

  // GitHub does not index every repository for search: a renamed one answers for its old name
  // with silence rather than with an error. Where search has any pull request for a repository it
  // covers it, so its silence on a page is a real empty answer; any other the caller reads on its
  // own. A failed check is not kept.
  const searchCoverage = yield* Cache.makeWith((request: SearchCoverage) => request.lookup, {
    capacity: SEARCH_COVERAGE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? SEARCH_COVERAGE_TTL : Duration.zero),
  });

  const coverageOf = (
    input: Parameters<NonNullable<PullRequestProviderApi["listChangeRequestsAcross"]>>[0],
    repository: string,
  ) =>
    new SearchCoverage(
      input.host,
      repository,
      Effect.suspend(() =>
        cli.searchPullRequests({
          cwd: input.cwd,
          host: input.host,
          repositories: [repository],
          state: "all",
          involvement: "all",
          viewer: input.viewer,
          limit: 1,
        }),
      ).pipe(Effect.map((batch) => batch.items.length > 0)),
    );

  const unresolvedBySearch = Effect.fn("GitHubPullRequestProvider.unresolvedBySearch")(function* (
    input: Parameters<NonNullable<PullRequestProviderApi["listChangeRequestsAcross"]>>[0],
    batch: GitHubPullRequestApi.GitHubPullRequestSearchBatch,
  ) {
    // A repository a page has rows for is covered without asking.
    yield* Effect.forEach(
      batch.items,
      (item) => Cache.set(searchCoverage, coverageOf(input, item.repository), true),
      { discard: true },
    );
    const answered = new Set(batch.items.map((item) => item.repository.trim().toLowerCase()));

    const silent = input.repositories.filter(
      (repository) => !answered.has(repository.trim().toLowerCase()),
    );

    // A truncated first slice can be silent about a covered repository whose rows are just
    // older than the cut, so it vouches for none. Past the first slice silence from a covered
    // repository means its rows are older rather than absent.
    if (input.cursor === undefined && batch.truncated) return silent;

    return yield* Effect.filter(
      silent,
      (repository) =>
        Cache.get(searchCoverage, coverageOf(input, repository)).pipe(
          Effect.map((covered) => !covered),
          Effect.orElseSucceed(() => true),
        ),
      { concurrency: SEARCH_COVERAGE_CONCURRENCY },
    );
  });

  const fail = (operation: string) => (error: GitHubPullRequestApi.GitHubPullRequestApiError) =>
    new PullRequestProviderError({
      provider: SourceControlProviderKind.make("github"),
      operation,
      ...gitHubProviderFailure(error),
      detail: error.message,
      cause: error,
    });

  const readChecks = (input: ProviderRepositoryRef & { readonly number: number }) =>
    cli.getPullRequestDetail(input).pipe(
      Effect.flatMap((pullRequest) =>
        (pullRequest.state !== "open"
          ? Effect.succeed({
              runs: EMPTY_WORKFLOW_RUN_APPROVALS,
              unavailable: false,
            })
          : pullRequest.headSha == null || pullRequest.headRepositoryOwner == null
            ? Effect.succeed({
                runs: EMPTY_WORKFLOW_RUN_APPROVALS,
                unavailable: true,
              })
            : cli
                .listWorkflowRunsRequiringApproval({
                  ...input,
                  headSha: pullRequest.headSha,
                  headBranch: pullRequest.headBranch,
                  headRepositoryOwner: pullRequest.headRepositoryOwner,
                  isCrossRepository: pullRequest.isCrossRepository === true,
                })
                .pipe(
                  Effect.matchEffect({
                    onFailure: (error) =>
                      isRateLimitOrPauseError(error)
                        ? Effect.fail(error)
                        : Effect.succeed({
                            runs: EMPTY_WORKFLOW_RUN_APPROVALS,
                            unavailable: true,
                          }),
                    onSuccess: (runs) => Effect.succeed({ runs, unavailable: false }),
                  }),
                )
        ).pipe(
          Effect.zip(
            pullRequest.state !== "open" || pullRequest.headSha == null
              ? Effect.succeed(EMPTY_WORKFLOW_RUN_APPROVALS)
              : cli.listUnfinishedWorkflowRuns({ ...input, headSha: pullRequest.headSha }).pipe(
                  Effect.catchIf(
                    (error) => !isRateLimitOrPauseError(error),
                    () => Effect.succeed(EMPTY_WORKFLOW_RUN_APPROVALS),
                  ),
                ),
            { concurrent: true },
          ),
          Effect.map(([workflowApprovals, unfinishedRuns]) =>
            workflowApprovals.unavailable
              ? {
                  ...pullRequest,
                  author: withAvatar(pullRequest.author, new Map(), input.host),
                  checks: withWorkflowApprovals(
                    withUnfinishedWorkflowRuns(pullRequest.checks, unfinishedRuns),
                    workflowApprovals.runs,
                    workflowApprovals.unavailable,
                  ),
                }
              : {
                  ...pullRequest,
                  author: withAvatar(pullRequest.author, new Map(), input.host),
                  checks: withWorkflowApprovals(
                    withUnfinishedWorkflowRuns(pullRequest.checks, unfinishedRuns),
                    workflowApprovals.runs,
                    workflowApprovals.unavailable,
                  ),
                  workflowApprovalsRequired: workflowApprovals.runs.length,
                },
          ),
        ),
      ),
    );

  const provider: PullRequestProviderApi = {
    kind: SourceControlProviderKind.make("github"),
    capabilities: CAPABILITIES,
    unavailableRequirement: UNAVAILABLE_REQUIREMENT,
    readsPublicHostWithoutCheckout: true,
    batchesReads: true,
    mergeMessageRewrite: removeAgentCredits,
    getRoutingIdentity: (input) =>
      cli.getRoutingIdentity(input).pipe(Effect.mapError(fail("routeIdentity"))),
    withVerifiedCredential: (input, use) =>
      cli
        .withVerifiedCredential(input, (identity) => use(identity).pipe(Effect.result))
        .pipe(Effect.mapError(fail("routeIdentity")), Effect.flatMap(Effect.fromResult)),

    getViewer: (input) =>
      cli
        .getViewerLogin({ cwd: input.cwd, host: input.host ?? "github.com" })
        .pipe(Effect.mapError(fail("getViewer"))),

    listChangeRequests: (input) =>
      cli
        .listPullRequests({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          state: input.state,
          involvement: input.involvement,
          viewer: input.viewer,
          limit: input.limit,
          query: input.query,
          cursor: input.cursor,
          filters: input.filters,
        })
        .pipe(
          Effect.mapError(fail("listChangeRequests")),
          Effect.map((page) => ({
            ...page,
            items: page.items.map((item) => ({
              ...(page.continues ? withViewerRequested(item, input) : item),
              author: withAvatar(item.author, new Map<string, string>(), input.host),
            })),
          })),
        ),

    listChangeRequestsAcross: (input) =>
      cli
        .searchPullRequests({
          cwd: input.cwd,
          host: input.host,
          repositories: input.repositories,
          state: input.state,
          involvement: input.involvement,
          viewer: input.viewer,
          limit: input.limit,
          query: input.query,
          cursor: input.cursor,
          filters: input.filters,
        })
        .pipe(
          Effect.mapError(fail("listChangeRequestsAcross")),
          Effect.flatMap((batch) =>
            Effect.map(unresolvedBySearch(input, batch), (unresolved) => ({
              truncated: batch.truncated,
              items: batch.items.map((item) => ({
                ...withViewerRequested(item, input),
                author: withAvatar(item.author, new Map<string, string>(), input.host),
              })),
              unresolved,
            })),
          ),
        ),

    listChangeRequestStats: (input) =>
      cli
        .listPullRequestStats({
          cwd: input.cwd,
          host: input.host,
          changeRequests: input.changeRequests,
        })
        .pipe(Effect.mapError(fail("listChangeRequestStats"))),

    getChangeRequestSummary: (input) =>
      cli.getPullRequestSummary(input).pipe(
        Effect.map((summary) =>
          summary.author === undefined
            ? { ...summary }
            : { ...summary, author: withAvatar(summary.author, new Map(), input.host) },
        ),
        Effect.mapError(fail("getChangeRequestSummary")),
      ),

    getChangeRequestStack: (input) =>
      cli.getPullRequestStack(input).pipe(Effect.mapError(fail("getChangeRequestStack"))),

    getChangeRequestWatchFingerprint: (input) =>
      cli
        .getPullRequestWatchFingerprint(input)
        .pipe(Effect.mapError(fail("getChangeRequestWatchFingerprint"))),

    changeRequestEvents: (input) => cli.pullRequestEvents(input),

    getChangeRequestPreview: (input) =>
      cli.getPullRequestPreview(input).pipe(Effect.mapError(fail("getChangeRequestPreview"))),

    getChangeRequestChecks: (input) =>
      cli.revalidateChecks(input, readChecks(input)).pipe(
        Effect.map(({ state, checks, workflowApprovalsRequired }) =>
          workflowApprovalsRequired === undefined
            ? { state, checks }
            : { state, checks, workflowApprovalsRequired },
        ),
        Effect.mapError(fail("getChangeRequestChecks")),
      ),

    getChangeRequest: (input) =>
      readChecks(input).pipe(
        Effect.map((pullRequest): ProviderChangeRequestDetail =>
          pullRequest.comparison?.behindBy == null
            ? {
                ...pullRequest,
                author: withAvatar(pullRequest.author, new Map<string, string>(), input.host),
                reviewers: [
                  ...pullRequest.reviewRequestLogins.map((login) => ({
                    login,
                    name: null,
                    avatarUrl: null,
                  })),
                  ...pullRequest.reviewRequestTeams,
                ],
                mergeCapabilities: pullRequest.viewerAccess.mergeCapabilities,
                viewerPermissions: {
                  ...gitHubViewerPermissions({
                    ...pullRequest.viewerAccess,
                    canUpdateBranch: pullRequest.comparison?.viewerCanUpdate === true,
                  }),
                  maintainerEdits: pullRequest.canEditMaintainerEdits,
                },
                baseComparison:
                  pullRequest.comparison === null || pullRequest.comparison.behindBy === null
                    ? "unknown"
                    : pullRequest.comparison.behindBy > 0
                      ? "behind"
                      : "up-to-date",
              }
            : {
                ...pullRequest,
                author: withAvatar(pullRequest.author, new Map<string, string>(), input.host),
                reviewers: [
                  ...pullRequest.reviewRequestLogins.map((login) => ({
                    login,
                    name: null,
                    avatarUrl: null,
                  })),
                  ...pullRequest.reviewRequestTeams,
                ],
                mergeCapabilities: pullRequest.viewerAccess.mergeCapabilities,
                viewerPermissions: {
                  ...gitHubViewerPermissions({
                    ...pullRequest.viewerAccess,
                    canUpdateBranch: pullRequest.comparison?.viewerCanUpdate === true,
                  }),
                  maintainerEdits: pullRequest.canEditMaintainerEdits,
                },
                baseComparison:
                  pullRequest.comparison === null || pullRequest.comparison.behindBy === null
                    ? "unknown"
                    : pullRequest.comparison.behindBy > 0
                      ? "behind"
                      : "up-to-date",
                behindBy: pullRequest.comparison.behindBy,
              },
        ),
        Effect.mapError(fail("getChangeRequest")),
      ),

    getChangeRequestActivity: (input) => {
      const threadRead = cli.listReviewThreadComments(input).pipe(
        Effect.catchIf(
          (error) => !isRateLimitOrPauseError(error),
          () =>
            Effect.succeed({
              comments: [],
              dismissalsByReviewId: new Map<string, string>(),
              reactions: [],
              reactionsById: new Map<string, ReadonlyArray<PullRequestReaction>>(),
              editedAtById: new Map<string, string>(),
              reviewThreads: [],
              commentCount: 0,
              truncated: true,
              reviewThreadsTruncated: true,
              reviewers: [],
              avatarsByLogin: new Map<string, string>(),
              botLogins: new Set<string>(),
              commits: [],
              viewer: { canUpdate: true, didAuthor: false },
            }),
        ),
      );

      return Effect.all([cli.getPullRequestActivity(input), threadRead], {
        concurrency: 2,
      }).pipe(
        Effect.mapError(fail("getChangeRequestActivity")),
        Effect.map(([pullRequest, reviewThreads]): ProviderChangeRequestActivity => {
          const commitStats = new Map<string, MutableCommitStats>(
            pullRequest.commits.map(({ oid, additions, deletions, changedFiles }) => {
              const stats: MutableCommitStats = {};

              if (additions !== undefined) {
                stats.additions = additions;
              }

              if (deletions !== undefined) {
                stats.deletions = deletions;
              }

              if (changedFiles !== undefined) stats.changedFiles = changedFiles;

              return [oid, stats];
            }),
          );

          return {
            author: withAvatar(
              pullRequest.author,
              reviewThreads.avatarsByLogin,
              input.host,
              reviewThreads.botLogins,
            ),
            reviewers: reviewThreads.reviewers,
            reactions: reviewThreads.reactions,
            commits: (reviewThreads.commits.length > 0
              ? reviewThreads.commits
              : pullRequest.commits
            ).map((commit) => ({
              ...commit,
              ...commitStats.get(commit.oid),
              authors: commit.authors?.map(
                (author) =>
                  withAvatar(
                    author,
                    reviewThreads.avatarsByLogin,
                    input.host,
                    reviewThreads.botLogins,
                  ) ?? author,
              ),
            })),
            comments: [...pullRequest.comments, ...reviewThreads.comments]
              .map((comment) => ({
                ...comment,
                // Dismissal reasons live on timeline events; HTML-only bot reviews need that fallback too.
                body:
                  comment.kind === "review" &&
                  comment.reviewState?.toUpperCase() === "DISMISSED" &&
                  rendersEmpty(comment.body)
                    ? (reviewThreads.dismissalsByReviewId.get(comment.id) ?? comment.body)
                    : comment.body,
                author: withAvatar(
                  comment.author,
                  reviewThreads.avatarsByLogin,
                  input.host,
                  reviewThreads.botLogins,
                ),
                reactions: comment.reactions ?? reviewThreads.reactionsById.get(comment.id) ?? [],
                editedAt: reviewThreads.editedAtById.get(comment.id) ?? comment.editedAt ?? null,
              }))
              .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
            commentCount: pullRequest.comments.length + reviewThreads.commentCount,
            commentsTruncated: pullRequest.truncated || reviewThreads.truncated,
            reviewThreadsTruncated: reviewThreads.reviewThreadsTruncated,
            reviewThreads: reviewThreads.reviewThreads.map((thread) => ({
              ...thread,
              comments: thread.comments.map((comment) => ({
                ...comment,
                author: withAvatar(
                  comment.author,
                  reviewThreads.avatarsByLogin,
                  input.host,
                  reviewThreads.botLogins,
                ),
              })),
            })),
          };
        }),
      );
    },

    getReviewThreadComments: (input) =>
      cli.getReviewThreadComments(input).pipe(Effect.mapError(fail("getReviewThreadComments"))),

    getViewerPermissions: (input) => {
      const lightAccess = cli
        .getViewerAccess({ ...input, allowReserve: true })
        .pipe(Effect.map((access) => gitHubViewerPermissions(access)));

      if (input.includeUpdateBranch === false) {
        return lightAccess.pipe(Effect.mapError(fail("getViewerPermissions")));
      }

      return cli.getPullRequestDetail(input).pipe(
        Effect.provideService(SourceControlRateLimit.Interactive, true),
        Effect.map((pullRequest) =>
          gitHubViewerPermissions({
            ...pullRequest.viewerAccess,
            canUpdateBranch:
              pullRequest.state === "open" && pullRequest.comparison?.viewerCanUpdate === true,
          }),
        ),
        Effect.catchIf(
          (error) => !isRateLimitOrPauseError(error),
          () => lightAccess,
        ),
        Effect.mapError(fail("getViewerPermissions")),
      );
    },

    getDiff: (input) => cli.getPullRequestDiff(input).pipe(Effect.mapError(fail("getDiff"))),

    getDiffFileContents: (input) =>
      cli.getPullRequestDiffFileContents(input).pipe(Effect.mapError(fail("getDiffFileContents"))),

    getFilesViewed: (input) =>
      cli.getPullRequestFilesViewed(input).pipe(Effect.mapError(fail("getFilesViewed"))),

    getFileStats: (input) =>
      cli.getPullRequestFileStats(input).pipe(Effect.mapError(fail("getFileStats"))),
    setFilesViewed: (input) =>
      cli.setPullRequestFilesViewed(input).pipe(Effect.mapError(fail("setFilesViewed"))),

    listReviewerCandidates: (input) =>
      cli.listReviewerCandidates(input).pipe(Effect.mapError(fail("listReviewerCandidates"))),

    setReviewerRequest: (input) =>
      cli
        .setReviewerRequest({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          reviewers: input.reviewers,
          requested: input.requested,
        })
        .pipe(Effect.mapError(fail("setReviewerRequest"))),

    listLabelCandidates: (input) =>
      cli.listLabelCandidates(input).pipe(Effect.mapError(fail("listLabelCandidates"))),

    listRepositoryLabels: (input) =>
      cli.listRepositoryLabels(input).pipe(Effect.mapError(fail("listRepositoryLabels"))),

    searchRepositoryAuthors: (input) =>
      cli.searchRepositoryAuthors(input).pipe(Effect.mapError(fail("searchRepositoryAuthors"))),

    searchRepositoryReferences: (input) =>
      cli
        .searchRepositoryReferences(input)
        .pipe(Effect.mapError(fail("searchRepositoryReferences"))),

    setLabels: (input) =>
      cli
        .setLabels({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          labels: input.labels,
          applied: input.applied,
        })
        .pipe(Effect.mapError(fail("setLabels"))),

    runAction: Effect.fn("GitHubPullRequestProvider.runAction")(function (input) {
      const actionInput: MutableRunPullRequestActionInput = {
        cwd: input.cwd,
        repository: input.repository,
        host: input.host,
        number: input.number,
        action: input.action,
      };

      if (input.removeAgentCreditsOnMerge === true) actionInput.removeAgentCreditsOnMerge = true;

      if (input.stackNumber !== undefined) actionInput.stackNumber = input.stackNumber;

      if (input.expectedStackHeads !== undefined) {
        actionInput.expectedStackHeads = input.expectedStackHeads;
      }

      if (input.expectedHeadSha !== undefined) actionInput.expectedHeadSha = input.expectedHeadSha;

      if (input.mergeMethod !== undefined) actionInput.mergeMethod = input.mergeMethod;

      if (input.updateMethod !== undefined) actionInput.updateMethod = input.updateMethod;

      return cli.runPullRequestAction(actionInput).pipe(Effect.mapError(fail("runAction")));
    }),

    getCheckLogs: (input) => cli.readCheckLogs(input).pipe(Effect.mapError(fail("getCheckLogs"))),
    rerunChecks: (input) => cli.rerunChecks(input).pipe(Effect.mapError(fail("rerunChecks"))),

    updateChangeRequest: (input) => {
      const updateInput: MutableUpdatePullRequestInput = {
        cwd: input.cwd,
        repository: input.repository,
        host: input.host,
        number: input.number,
      };

      if (input.maintainerCanModify !== undefined) {
        updateInput.maintainerCanModify = input.maintainerCanModify;
      }

      if (input.title !== undefined) updateInput.title = input.title;

      if (input.body !== undefined) updateInput.body = input.body;

      return cli.updatePullRequest(updateInput).pipe(Effect.mapError(fail("updateChangeRequest")));
    },

    comment: (input) => cli.commentOnPullRequest(input).pipe(Effect.mapError(fail("comment"))),

    updateComment: (input) =>
      cli
        .updateComment({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          commentId: input.commentId,
          kind: input.kind,
          body: input.body,
        })
        .pipe(Effect.mapError(fail("updateComment"))),

    submitReview: (input) => cli.submitReview(input).pipe(Effect.mapError(fail("submitReview"))),

    replyToThread: (input) =>
      cli
        .replyToReviewThread({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          threadId: input.threadId,
          body: input.body,
        })
        .pipe(Effect.mapError(fail("replyToThread"))),

    setReaction: (input) =>
      cli
        .setReaction(
          input.subjectId === undefined
            ? {
                cwd: input.cwd,
                repository: input.repository,
                host: input.host,
                number: input.number,
                content: input.content,
                reacted: input.reacted,
              }
            : {
                cwd: input.cwd,
                repository: input.repository,
                host: input.host,
                number: input.number,
                subjectId: input.subjectId,
                content: input.content,
                reacted: input.reacted,
              },
        )
        .pipe(Effect.mapError(fail("setReaction"))),

    setThreadResolution: (input) =>
      cli
        .setReviewThreadResolution({
          cwd: input.cwd,
          repository: input.repository,
          host: input.host,
          number: input.number,
          threadId: input.threadId,
          resolved: input.resolved,
        })
        .pipe(Effect.mapError(fail("setThreadResolution"))),
  };

  return provider;
});
