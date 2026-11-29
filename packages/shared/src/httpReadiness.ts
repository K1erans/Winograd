import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import { HttpClient, HttpClientRequest } from "effect/http";
import { Predicate } from "effect";

const DEFAULT_HTTP_READY_PROBE_TIMEOUT_MS = 1_000;

interface ReadinessCauseSummary {
  _tag?: string;
  message?: string;
  reason?: unknown;
  cause?: unknown;
}

function describeReadinessCause(cause: unknown): unknown {
  if (cause instanceof Error) {
    const tag = Predicate.hasProperty(cause, "_tag") ? cause._tag : undefined;
    const nested = cause.cause;

    return nested === undefined
      ? {
          ...(Predicate.isString(tag) ? { _tag: tag } : { name: cause.name }),
          message: cause.message,
        }
      : {
          ...(Predicate.isString(tag) ? { _tag: tag } : { name: cause.name }),
          message: cause.message,
          cause: describeReadinessCause(nested),
        };
  }

  if (!Predicate.isObjectOrArray(cause)) {
    return cause;
  }

  const tag = Predicate.hasProperty(cause, "_tag") ? cause._tag : undefined;
  const message = Predicate.hasProperty(cause, "message") ? cause.message : undefined;
  const reason = Predicate.hasProperty(cause, "reason") ? cause.reason : undefined;
  const nested = Predicate.hasProperty(cause, "cause") ? cause.cause : undefined;
  const summary: ReadinessCauseSummary = {};

  if (Predicate.isString(tag)) summary._tag = tag;

  if (Predicate.isString(message)) summary.message = message;

  if (reason !== undefined) summary.reason = describeReadinessCause(reason);

  if (nested !== undefined) summary.cause = describeReadinessCause(nested);

  return summary;
}

export const waitForHttpReady = Effect.fn("shared.httpReadiness.waitForHttpReady")(function* <
  E,
>(input: {
  readonly baseUrl: string;
  readonly path?: string;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly probeTimeoutMs?: number;
  /** Decides from the body of a successful response whether the listener counts as ready. */
  readonly accept?: (body: string) => Effect.Effect<boolean>;
  readonly makeError: (info: {
    readonly requestUrl: string;
    readonly probeTimeoutMs: number;
    readonly attempt: number;
    readonly cause: unknown;
  }) => E;
}): Effect.fn.Return<void, E, HttpClient.HttpClient> {
  const timeoutMs = input.timeoutMs ?? 30_000;
  const intervalMs = input.intervalMs ?? 100;
  const probeTimeoutMs = input.probeTimeoutMs ?? DEFAULT_HTTP_READY_PROBE_TIMEOUT_MS;

  const retryPolicy = Schedule.spaced(Duration.millis(intervalMs)).pipe(
    Schedule.upTo({ times: Math.max(0, Math.ceil(timeoutMs / intervalMs)) }),
  );

  const requestUrl = new URL(input.path ?? "/", input.baseUrl).toString();
  const client = yield* HttpClient.HttpClient;
  const lastProbeFailure = yield* Ref.make<unknown>(null);
  let attempt = 0;

  const makeError = input.makeError;
  const madeErrors = new WeakSet<object>();

  const fail = (cause: unknown): E => {
    const error = makeError({ requestUrl, probeTimeoutMs, attempt, cause });

    if (Predicate.isObjectOrArray(error)) {
      madeErrors.add(error);
    }

    return error;
  };

  const isMadeError = (value: unknown): value is E =>
    Predicate.isObjectOrArray(value) && madeErrors.has(value);

  yield* Effect.logDebug("httpReadiness.start", {
    baseUrl: input.baseUrl,
    requestUrl,
    timeoutMs,
    intervalMs,
    probeTimeoutMs,
  });

  const readinessClient = client.pipe(
    HttpClient.filterStatusOk,
    HttpClient.transform((effect) =>
      Effect.gen(function* () {
        attempt += 1;

        const responseOption = yield* effect.pipe(
          Effect.timeoutOption(Duration.millis(probeTimeoutMs)),
          Effect.mapError((cause) => fail(cause)),
        );

        return yield* Effect.fromOption(responseOption, () =>
          fail({
            kind: "probe-timeout",
            attempt,
            probeTimeoutMs,
          }),
        );
      }).pipe(
        Effect.mapError((cause) => (isMadeError(cause) ? cause : fail(cause))),
        Effect.tapError((cause) =>
          Ref.set(lastProbeFailure, {
            attempt,
            cause: describeReadinessCause(cause),
          }),
        ),
      ),
    ),
    HttpClient.tap((response) =>
      response.text.pipe(
        Effect.orElseSucceed(() => ""),
        Effect.flatMap((body) => input.accept?.(body) ?? Effect.succeed(true)),
        Effect.flatMap((accepted) =>
          accepted ? Effect.void : Effect.fail(fail({ kind: "response-not-accepted", attempt })),
        ),
        Effect.tapError((cause) =>
          Ref.set(lastProbeFailure, { attempt, cause: describeReadinessCause(cause) }),
        ),
      ),
    ),
    HttpClient.retry(retryPolicy),
  );

  const result = yield* readinessClient.execute(HttpClientRequest.get(requestUrl)).pipe(
    Effect.mapError((cause) => (isMadeError(cause) ? cause : fail(cause))),
    Effect.timeoutOption(Duration.millis(timeoutMs)),
  );

  return yield* Option.match(result, {
    onSome: () =>
      Effect.logDebug("httpReadiness.succeeded", {
        baseUrl: input.baseUrl,
        requestUrl,
        attempts: attempt,
      }),
    // The enclosing operation owns the span for this inline handler.
    onNone: Effect.fnUntraced(function* () {
      const lastFailure = yield* Ref.get(lastProbeFailure);
      yield* Effect.logWarning("httpReadiness.timedOut", {
        baseUrl: input.baseUrl,
        requestUrl,
        timeoutMs,
        intervalMs,
        probeTimeoutMs,
        attempts: attempt,
        lastFailure,
      });

      return yield* Effect.fail(
        fail({
          kind: "overall-timeout",
          baseUrl: input.baseUrl,
          timeoutMs,
          lastFailure,
        }),
      );
    }),
  });
});
