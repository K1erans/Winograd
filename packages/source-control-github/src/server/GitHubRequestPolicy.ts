import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import { Predicate } from "effect";

const DEFAULT_TIMEOUT = Duration.seconds(30);

/** GitHub's secondary limits penalize concurrent bursts. */
const CONCURRENCY = 8;
const REQUEST_HEADERS = { "x-github-api-version": "2022-11-28", "user-agent": "t3code" };

/** Pin requests to this host's credential across account switches. Keep it out of RPCs/cache keys. */
export const PinnedGitHubCredential = Context.Reference<{
  readonly host: string;
  readonly token: Redacted.Redacted<string>;
  readonly credentialFingerprint: string;
  readonly source?: GitHubCredentials.GitHubCredentialSource;
} | null>("@t3tools/source-control-github/server/GitHubRequestPolicy/PinnedGitHubCredential", {
  defaultValue: () => null,
});

export class GitHubApiRequestError extends Schema.TaggedError<GitHubApiRequestError>()(
  "GitHubApiRequestError",
  { host: Schema.String, operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not reach GitHub at ${this.host}.`;
  }
}

export class GitHubApiAuthenticationError extends Schema.TaggedError<GitHubApiAuthenticationError>()(
  "GitHubApiAuthenticationError",
  { host: Schema.String, operation: Schema.String },
) {
  override get message(): string {
    return `GitHub refused the credential for ${this.host}. Run \`gh auth login --hostname ${this.host}\` and retry.`;
  }
}

export class GitHubApiRateLimitError extends Schema.TaggedError<GitHubApiRateLimitError>()(
  "GitHubApiRateLimitError",
  {
    host: Schema.String,
    operation: Schema.String,
    retryAt: Schema.optionalKey(Schema.Finite),
  },
) {
  override get message(): string {
    return "GitHub API rate limit exceeded.";
  }
}

export class GitHubApiNotFoundError extends Schema.TaggedError<GitHubApiNotFoundError>()(
  "GitHubApiNotFoundError",
  {
    host: Schema.String,
    operation: Schema.String,
    githubErrors: Schema.optionalKey(Schema.Array(Schema.String)),
    /** The source of the credential the refused request carried, when known. */
    credential: Schema.optionalKey(GitHubCredentials.GitHubCredentialSource),
  },
) {
  override get message(): string {
    const missing =
      "GitHub could not find the requested resource, or the credential cannot see it.";

    return this.githubErrors !== undefined && this.githubErrors.length > 0
      ? `${missing} GitHub said: ${this.githubErrors.join("; ")}`
      : missing;
  }
}

export class GitHubApiResponseError extends Schema.TaggedError<GitHubApiResponseError>()(
  "GitHubApiResponseError",
  {
    host: Schema.String,
    operation: Schema.String,
    status: Schema.Int,
    githubErrors: Schema.optionalKey(Schema.Array(Schema.String)),
    githubErrorTypes: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.String))),
  },
) {
  override get message(): string {
    return this.githubErrors !== undefined && this.githubErrors.length > 0
      ? `GitHub returned an error: ${this.githubErrors.join("; ")}`
      : `GitHub returned HTTP ${this.status}.`;
  }
}

/** GraphQL reports a refusal as typed errors on an HTTP 200. */
export const isForbiddenResponse = (error: GitHubApiResponseError): boolean =>
  error.status === 403 ||
  (error.githubErrorTypes?.includes("FORBIDDEN") === true &&
    error.githubErrorTypes.every((type) => type === "FORBIDDEN" || type === "NOT_FOUND"));

export type GitHubApiError =
  | GitHubCredentials.GitHubCredentialUnavailableError
  | GitHubAppSignIn.GitHubAppSessionError
  | GitHubApiRequestError
  | GitHubApiAuthenticationError
  | GitHubApiRateLimitError
  | GitHubApiNotFoundError
  | GitHubApiResponseError
  | SourceControlRateLimit.SourceControlRateLimitPausedError;

export interface GitHubApiUrls {
  readonly rest: string;
  readonly graphql: string;
}

export function gitHubApiUrls(host: string): GitHubApiUrls {
  const normalized = normalizeHost(host);

  if (normalized === "github.com") {
    return { rest: "https://api.github.com", graphql: "https://api.github.com/graphql" };
  }

  if (normalized.endsWith(".ghe.com")) {
    return {
      rest: `https://api.${normalized}`,
      graphql: `https://api.${normalized}/graphql`,
    };
  }

  return { rest: `https://${normalized}/api/v3`, graphql: `https://${normalized}/api/graphql` };
}

interface RateLimitSpanAttributes {
  "github.ratelimit.limit"?: number;
  "github.ratelimit.remaining"?: number;
  "github.ratelimit.used"?: number;
  "github.ratelimit.reset"?: number;
  "github.ratelimit.resource"?: string;
}

function rateLimitAttributes(
  headers: Readonly<Record<string, string | undefined>>,
): RateLimitSpanAttributes {
  const attributes: RateLimitSpanAttributes = {};

  const numericHeader = (name: string) => {
    const raw = headers[name];
    const value = Number(raw);

    return raw !== undefined && Number.isFinite(value) ? value : undefined;
  };

  const limit = numericHeader("x-ratelimit-limit");

  if (limit !== undefined) attributes["github.ratelimit.limit"] = limit;
  const remaining = numericHeader("x-ratelimit-remaining");

  if (remaining !== undefined) attributes["github.ratelimit.remaining"] = remaining;
  const used = numericHeader("x-ratelimit-used");

  if (used !== undefined) attributes["github.ratelimit.used"] = used;
  const reset = numericHeader("x-ratelimit-reset");

  if (reset !== undefined) attributes["github.ratelimit.reset"] = reset;

  const resource = headers["x-ratelimit-resource"];

  if (resource !== undefined) attributes["github.ratelimit.resource"] = resource;

  return attributes;
}

function retryAtFrom(
  headers: Readonly<Record<string, string | undefined>>,
  now: number,
): number | undefined {
  const fromRetryAfter = SourceControlRateLimit.retryAtFromHeader(headers["retry-after"], now);

  if (fromRetryAfter !== undefined) return fromRetryAfter;
  const reset = Number(headers["x-ratelimit-reset"]) * 1_000;

  return Number.isFinite(reset) && reset > now ? reset : undefined;
}

/**
 * HTTP 200 GraphQL rate limits use RATE_LIMITED or untyped errors with quota headers. A 403 is a
 * limit only when its quota, body or GraphQL errors name one (older hosts say "abuse detection
 * mechanism"): a proxy in front of GitHub Enterprise can refuse with `Retry-After` alone.
 */
export function isRateLimited(input: {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly graphqlErrors?: ReadonlyArray<{
    readonly type?: unknown;
    readonly message?: string | undefined;
  }>;
  readonly body?: string;
}): boolean {
  const { status, headers, graphqlErrors: errors } = input;

  return (
    status === 429 ||
    (errors !== undefined &&
      (headers["x-ratelimit-remaining"] === "0" ||
        errors.some(
          (error) =>
            error.type === "RATE_LIMITED" ||
            (Predicate.isString(error.message) &&
              /rate limit (already )?exceeded/i.test(error.message)),
        ))) ||
    (status === 403 &&
      (headers["x-ratelimit-remaining"] === "0" ||
        namesLimit(input.body) ||
        (errors ?? []).some((error) => namesLimit(error.message))))
  );
}

function namesLimit(text: string | undefined): boolean {
  return text !== undefined && /rate limit|abuse detection mechanism/i.test(text);
}

export type GitHubAnswer<A> = Data.TaggedEnum<{
  readonly Ok: {
    readonly status: number | undefined;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly value: A;
    /** GitHub left part of the answer out as not found or forbidden for this credential. */
    readonly withheld?: boolean;
  };
  readonly RateLimited: {
    readonly status: number | undefined;
    readonly headers: Readonly<Record<string, string | undefined>>;
  };
  readonly Unauthorized: {
    readonly status: number | undefined;
    readonly headers: Readonly<Record<string, string | undefined>>;
  };
  readonly NotFound: {
    readonly status: number | undefined;
    readonly headers: Readonly<Record<string, string | undefined>>;
  };
  readonly Failed: {
    readonly status: number | undefined;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly messages?: ReadonlyArray<string> | undefined;
  };
}>;

interface GitHubAnswerDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: GitHubAnswer<this["A"]>;
}

export const GitHubAnswer = Data.taggedEnum<GitHubAnswerDefinition>();

export interface GitHubRequest {
  readonly host: string;
  readonly operation: string;
  /** The quota the request spends: `core` for REST, `graphql` for GraphQL. */
  readonly resource: string;
  readonly allowReserve: boolean;
  /** Covers sending and reading the answer. Defaults to 30 seconds. */
  readonly timeout?: Duration.Input | undefined;
}

/** REST/GraphQL share credentials, slots, quota reserves and host-wide pauses. */
export class GitHubRequestPolicy extends Context.Service<
  GitHubRequestPolicy,
  {
    /**
     * send receives auth/version headers and the source of the credential they carry; its
     * failures pass through unchanged.
     */
    readonly request: <A, E, R>(
      input: GitHubRequest,
      send: (
        headers: Readonly<Record<string, string>>,
        source: GitHubCredentials.GitHubCredentialSource | undefined,
      ) => Effect.Effect<GitHubAnswer<A>, E, R>,
    ) => Effect.Effect<A, E | GitHubApiError, R>;
    /**
     * The credential requests to `host` use: a token saved in Settings, else the app sign-in,
     * else `GH_TOKEN` or `gh`. `personal` skips the app, for repositories it cannot reach.
     */
    readonly credential: (
      host: string,
      options?: { readonly personal?: boolean },
    ) => Effect.Effect<GitHubHeldCredential, GitHubApiError>;
    /** The app sign-in's own credential, whatever else outranks it; none when not signed in. */
    readonly appCredential: (
      host: string,
    ) => Effect.Effect<Option.Option<GitHubHeldCredential>, GitHubAppSignIn.GitHubAppSessionError>;
  }
>()("@t3tools/source-control-github/server/GitHubRequestPolicy") {}

export interface GitHubHeldCredential {
  readonly source?: GitHubCredentials.GitHubCredentialSource;
  readonly token: Redacted.Redacted<string>;
  readonly fingerprint: string;
}

interface ChosenCredential extends GitHubHeldCredential {
  readonly fromApp: boolean;
}

type AttemptOutcome<A> = Data.TaggedEnum<{
  readonly Retry: { readonly with: ChosenCredential };
  readonly Done: { readonly value: A };
}>;

interface AttemptOutcomeDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: AttemptOutcome<this["A"]>;
}

const AttemptOutcome = Data.taggedEnum<AttemptOutcomeDefinition>();

/**
 * The app reaches only repositories where it is installed. A not-found or "not accessible by
 * integration" answer to its token is worth one more try with the user's own credential.
 */
function refusedToApp<A>(answer: GitHubAnswer<A>): boolean {
  return GitHubAnswer.$match(answer, {
    NotFound: () => true,
    Ok: (ok) => ok.withheld === true,
    Failed: (failed) =>
      failed.status === 403 &&
      (failed.messages ?? []).some((message) => /not accessible by integration/i.test(message)),
    RateLimited: () => false,
    Unauthorized: () => false,
  });
}

/** @public */
export const make = Effect.gen(function* () {
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const appSignIn = yield* GitHubAppSignIn.GitHubAppSignIn;
  const quota = yield* GitHubQuota.GitHubQuota;
  const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
  const slots = yield* Semaphore.make(CONCURRENCY);

  const personalCredential = (host: string) =>
    credentials.get(host).pipe(
      Effect.map((held): ChosenCredential => ({
        token: held.token,
        fingerprint: held.fingerprint,
        source: held.source,
        fromApp: false,
      })),
    );

  const appCredential: GitHubRequestPolicy["Service"]["appCredential"] = Effect.fn(
    "GitHubRest.appCredential",
  )(function* (host) {
    const token = yield* appSignIn.token(normalizeHost(host));

    if (Option.isNone(token)) return Option.none();

    return Option.some({
      source: "app" as const,
      token: Redacted.make(token.value),
      fingerprint: yield* credentials.fingerprint(normalizeHost(host), token.value),
    });
  });

  const choose = Effect.fn("GitHubRest.credential")(function* (host: string, personal: boolean) {
    const pinned = yield* PinnedGitHubCredential;

    if (pinned !== null) {
      if (pinned.host !== host) {
        return yield* new GitHubApiAuthenticationError({ host, operation: "credential" });
      }

      return (
        pinned.source === undefined
          ? { token: pinned.token, fingerprint: pinned.credentialFingerprint, fromApp: false }
          : {
              token: pinned.token,
              fingerprint: pinned.credentialFingerprint,
              source: pinned.source,
              fromApp: false,
            }
      ) satisfies ChosenCredential;
    }

    const saved = yield* credentials.saved(host);

    if (Option.isSome(saved)) {
      return {
        token: saved.value.token,
        fingerprint: saved.value.fingerprint,
        source: saved.value.source,
        fromApp: false,
      };
    }

    if (personal) return yield* personalCredential(host);
    const app = yield* Effect.result(appCredential(host));

    // An app session that cannot refresh right now steps aside for the user's own credential.
    if (Result.isFailure(app)) {
      return yield* personalCredential(host).pipe(Effect.mapError(() => app.failure));
    }

    if (Option.isNone(app.success)) return yield* personalCredential(host);

    return { ...app.success.value, fromApp: true } satisfies ChosenCredential;
  });

  const credential: GitHubRequestPolicy["Service"]["credential"] = (host, options) =>
    choose(normalizeHost(host), options?.personal === true).pipe(
      Effect.map(({ token, fingerprint, source }) =>
        source === undefined ? { token, fingerprint } : { token, fingerprint, source },
      ),
    );

  // The REST/GraphQL transport span owns request and quota metadata.
  const request: GitHubRequestPolicy["Service"]["request"] = Effect.fnUntraced(function* <A, E, R>(
    input: GitHubRequest,
    send: (
      headers: Readonly<Record<string, string>>,
      source: GitHubCredentials.GitHubCredentialSource | undefined,
    ) => Effect.Effect<GitHubAnswer<A>, E, R>,
  ) {
    const host = normalizeHost(input.host);
    const context = { host, operation: input.operation };
    yield* Effect.annotateCurrentSpan({
      "github.host": host,
      "github.operation": input.operation,
    });
    const scope = yield* SourceControlRateLimit.CredentialScope;
    // A refusal pauses the whole host, whichever quota it spent: the key PullRequestService
    // records its own backoff under.
    const key = { provider: SourceControlProviderKind.make("github"), host };

    // Settlement annotates the request span with status and rate-limit attributes.
    const settle = Effect.fnUntraced(function* (
      lease: number,
      answer: GitHubAnswer<A>,
      held: ChosenCredential,
    ) {
      yield* quota.observe(host, answer.headers);
      yield* Effect.annotateCurrentSpan(
        answer.status === undefined
          ? { ...rateLimitAttributes(answer.headers) }
          : { "http.response.status_code": answer.status, ...rateLimitAttributes(answer.headers) },
      );

      return yield* GitHubAnswer.$match(answer, {
        Ok: (ok) => limits.recordSuccess({ ...key, lease }).pipe(Effect.as(ok.value)),
        RateLimited: Effect.fnUntraced(function* (rateLimited) {
          const retryAt = retryAtFrom(rateLimited.headers, yield* Clock.currentTimeMillis);
          yield* limits.recordRateLimit({ ...key, lease, retryAt });
          yield* Effect.annotateCurrentSpan(
            retryAt === undefined
              ? { "github.rate_limited": true }
              : { "github.rate_limited": true, "github.retry_at": retryAt },
          );

          return yield* new GitHubApiRateLimitError(
            retryAt === undefined ? { ...context } : { ...context, retryAt },
          );
        }),
        Unauthorized: Effect.fnUntraced(function* () {
          // The source may hold a newer token than the one that was refused.
          yield* appSignIn.invalidate(host, Redacted.value(held.token));
          yield* credentials.invalidate(host);

          return yield* new GitHubApiAuthenticationError(context);
        }),
        NotFound: () =>
          Effect.fail(
            new GitHubApiNotFoundError(
              held.source === undefined ? { ...context } : { ...context, credential: held.source },
            ),
          ),
        Failed: (failed) =>
          Effect.fail(
            new GitHubApiResponseError(
              failed.messages === undefined
                ? { ...context, status: failed.status ?? 200 }
                : { ...context, status: failed.status ?? 200, githubErrors: failed.messages },
            ),
          ),
      });
    });

    /** One send under `held`; `Retry` hands an app-refused request to the user's credential. */
    const attempt = (held: ChosenCredential) =>
      slots
        .withPermit(
          Effect.gen(function* () {
            const lease = yield* quota
              .admit(host, input.resource, { allowReserve: input.allowReserve })
              .pipe(
                Effect.andThen(
                  limits.check(key, input.allowReserve ? { allowPaused: true } : undefined),
                ),
                Effect.tapError((paused) =>
                  Effect.annotateCurrentSpan({
                    "github.paused": true,
                    "github.retry_at": paused.retryAt,
                  }),
                ),
              );

            // One deadline covers the headers and the body: a host that answers headers and then
            // stalls must not hold a shared slot for undici's own five-minute body timeout.
            const answer = yield* send(
              { ...REQUEST_HEADERS, authorization: `Bearer ${Redacted.value(held.token)}` },
              held.source,
            ).pipe(
              Effect.timeoutOrElse({
                duration: input.timeout ?? DEFAULT_TIMEOUT,
                orElse: () =>
                  Effect.fail(
                    new GitHubApiRequestError({ ...context, cause: new Cause.TimeoutError() }),
                  ),
              }),
            );

            if (held.fromApp && refusedToApp(answer)) {
              const personal = yield* Effect.option(personalCredential(host));

              if (Option.isSome(personal)) {
                yield* quota.observe(host, answer.headers);
                yield* limits.recordSuccess({ ...key, lease });
                yield* Effect.annotateCurrentSpan({ "github.app_refused": true });

                return AttemptOutcome.Retry<A>({ with: personal.value });
              }
            }

            return AttemptOutcome.Done<A>({ value: yield* settle(lease, answer, held) });
          }),
        )
        // The rate-limit scope follows the credential, so a pause on one account never blocks another.
        .pipe(
          Effect.provideService(SourceControlRateLimit.CredentialScope, scope || held.fingerprint),
        );

    // Only an app credential is handed on, so this runs at most twice.
    let held = yield* choose(host, false);

    while (true) {
      const outcome = yield* attempt(held);

      if (AttemptOutcome.$is("Done")(outcome)) return outcome.value;
      held = outcome.with;
    }
  });

  return GitHubRequestPolicy.of({ request, credential, appCredential });
});

export const layer = Layer.effect(GitHubRequestPolicy, make);
