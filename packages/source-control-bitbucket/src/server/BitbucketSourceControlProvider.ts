import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SourceControlProviderError, type ChangeRequest } from "@t3tools/contracts";

import * as BitbucketApi from "./BitbucketApi.ts";
import type { NormalizedBitbucketPullRequestRecord } from "./bitbucketPullRequests.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import type { SourceControlApiDiscoverySpec } from "@t3tools/source-control-core/server/discovery";

const isRepositoryLocatorError = Schema.is(BitbucketApi.BitbucketRepositoryLocatorError);

/** A repository named some other way than `workspace/repository` is the user's to fix. */
const repositoryDetail = (error: BitbucketApi.BitbucketApiError, fallback: string) =>
  isRepositoryLocatorError(error) ? error.detail : fallback;

function toChangeRequest(summary: NormalizedBitbucketPullRequestRecord): ChangeRequest {
  let changeRequest: ChangeRequest = {
    provider: SourceControlProviderKind.make("bitbucket"),
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    state: summary.state,
    updatedAt: summary.updatedAt ?? Option.none(),
  };

  if (summary.headSha !== undefined) {
    changeRequest = { ...changeRequest, headSha: summary.headSha };
  }

  if (summary.isDraft === true) {
    changeRequest = { ...changeRequest, isDraft: true };
  }

  if (summary.isCrossRepository !== undefined) {
    changeRequest = { ...changeRequest, isCrossRepository: summary.isCrossRepository };
  }

  if (summary.headRepositoryNameWithOwner !== undefined) {
    changeRequest = {
      ...changeRequest,
      headRepositoryNameWithOwner: summary.headRepositoryNameWithOwner,
    };
  }

  if (summary.headRepositoryOwnerLogin !== undefined) {
    changeRequest = {
      ...changeRequest,
      headRepositoryOwnerLogin: summary.headRepositoryOwnerLogin,
    };
  }

  return changeRequest;
}

export const make = Effect.gen(function* () {
  const bitbucket = yield* BitbucketApi.BitbucketApi;

  return SourceControlProvider.SourceControlProvider.of({
    kind: SourceControlProviderKind.make("bitbucket"),
    listChangeRequests: Effect.fn("BitbucketSourceControlProvider.listChangeRequests")(
      function (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);

        let request: Parameters<typeof bitbucket.listPullRequests>[0] = {
          cwd: input.cwd,
          headSelector: input.headSelector,
          state: input.state,
        };

        if (input.context) {
          request = { ...request, context: input.context };
        }

        if (source) {
          request = { ...request, source };
        }

        if (input.limit !== undefined) {
          request = { ...request, limit: input.limit };
        }

        return bitbucket.listPullRequests(request).pipe(
          Effect.map((items) => items.map(toChangeRequest)),
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "listChangeRequests",
                cwd: input.cwd,
                reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.headSelector,
                ),
                detail: "Failed to list change requests.",
                cause: error,
              }),
          ),
        );
      },
    ),
    getChangeRequest: Effect.fn("BitbucketSourceControlProvider.getChangeRequest")(
      function (input) {
        return bitbucket.getPullRequest(input).pipe(
          Effect.map(toChangeRequest),
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "getChangeRequest",
                cwd: input.cwd,
                reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.reference,
                ),
                detail: "Failed to get change request.",
                cause: error,
              }),
          ),
        );
      },
    ),
    createChangeRequest: Effect.fn("BitbucketSourceControlProvider.createChangeRequest")(
      function (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);

        let request: Parameters<typeof bitbucket.createPullRequest>[0] = {
          cwd: input.cwd,
          baseBranch: input.baseRefName,
          headSelector: input.headSelector,
          title: input.title,
          bodyFile: input.bodyFile,
        };

        if (input.context) {
          request = { ...request, context: input.context };
        }

        if (source) {
          request = { ...request, source };
        }

        if (input.target) {
          request = { ...request, target: input.target };
        }

        return bitbucket.createPullRequest(request).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "createChangeRequest",
                cwd: input.cwd,
                reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.headSelector,
                ),
                detail: "Failed to create change request.",
                cause: error,
              }),
          ),
        );
      },
    ),
    getRepositoryCloneUrls: Effect.fn("BitbucketSourceControlProvider.getRepositoryCloneUrls")(
      function (input) {
        return bitbucket.getRepositoryCloneUrls(input).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "getRepositoryCloneUrls",
                cwd: input.cwd,
                repository: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.repository,
                ),
                detail: repositoryDetail(error, "Failed to get repository clone URLs."),
                cause: error,
              }),
          ),
        );
      },
    ),
    createRepository: Effect.fn("BitbucketSourceControlProvider.createRepository")(
      function (input) {
        return bitbucket.createRepository(input).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "createRepository",
                cwd: input.cwd,
                repository: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.repository,
                ),
                detail: repositoryDetail(error, "Failed to create repository."),
                cause: error,
              }),
          ),
        );
      },
    ),
    getDefaultBranch: Effect.fn("BitbucketSourceControlProvider.getDefaultBranch")(
      function (input) {
        return bitbucket
          .getDefaultBranch(
            input.context ? { cwd: input.cwd, context: input.context } : { cwd: input.cwd },
          )
          .pipe(
            Effect.mapError(
              (error) =>
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("bitbucket"),
                  operation: "getDefaultBranch",
                  cwd: input.cwd,
                  detail: "Failed to get default branch.",
                  cause: error,
                }),
            ),
          );
      },
    ),
    checkoutChangeRequest: Effect.fn("BitbucketSourceControlProvider.checkoutChangeRequest")(
      function (input) {
        let request: Parameters<typeof bitbucket.checkoutPullRequest>[0] = {
          cwd: input.cwd,
          reference: input.reference,
        };

        if (input.context) {
          request = { ...request, context: input.context };
        }

        if (input.force !== undefined) {
          request = { ...request, force: input.force };
        }

        return bitbucket.checkoutPullRequest(request).pipe(
          Effect.mapError(
            (error) =>
              new SourceControlProviderError({
                provider: SourceControlProviderKind.make("bitbucket"),
                operation: "checkoutChangeRequest",
                cwd: input.cwd,
                reference: SourceControlProvider.transportSafeSourceControlErrorValue(
                  input.reference,
                ),
                detail: "Failed to check out change request.",
                cause: error,
              }),
          ),
        );
      },
    ),
  });
});

export const makeDiscovery = Effect.gen(function* () {
  const bitbucket = yield* BitbucketApi.BitbucketApi;

  return {
    type: "api",
    kind: SourceControlProviderKind.make("bitbucket"),
    label: "Bitbucket",
    installHint: "Add a Bitbucket token in Settings → Source control & issues.",
    probeAuth: bitbucket.probeAuth,
  } satisfies SourceControlApiDiscoverySpec;
});
