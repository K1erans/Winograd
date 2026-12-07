import * as AiError from "effect/ai/AiError";
import * as DecisionModel from "effect/ai/DecisionModel";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export const JEV_MODEL = "jev-latest";

export const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";

const MODULE = "TypeSafeDecisionModel";

const SystemOneResponse = Schema.Struct({
  answers: Schema.Record(
    Schema.String,
    Schema.Struct({ type: Schema.String, noul: Schema.optionalKey(Schema.Number) }),
  ),
  usage: Schema.optionalKey(
    Schema.Struct({
      input_tokens: Schema.optionalKey(Schema.Number),
      output_tokens: Schema.optionalKey(Schema.Number),
    }),
  ),
});

const decodeResponse = HttpClientResponse.schemaBodyJson(SystemOneResponse);

const aiError = (reason: AiError.AiErrorReason) =>
  AiError.make({ module: MODULE, method: "decide", reason });

// Reasons never carry the request, its headers, the key, or the response body: all of them reach logs.
const transportError = (url: string) =>
  aiError(new AiError.NetworkError({ reason: "TransportError", method: "POST", url }));

const unreadableResponse = aiError(
  new AiError.InvalidResponseError({
    description: "TypeSafe returned a reply that could not be read.",
  }),
);

/** Answers probability decisions with TypeSafe's System One; the router needs nothing else. */
export const make = Effect.fn("TypeSafeDecisionModel.make")(function* (options: {
  readonly apiKey: Redacted.Redacted<string>;
  readonly model: string;
  readonly url: string;
}) {
  const http = yield* HttpClient.HttpClient;

  return yield* DecisionModel.make({
    probabilityPrecision: 2,
    decide: Effect.fn("TypeSafeDecisionModel.decide")(function* ({ state, decisions }) {
      const questions: Record<string, { type: "noul"; instructions: unknown }> =
        Object.create(null);

      for (const [key, decision] of Object.entries(decisions)) {
        if (!Predicate.isTagged(decision, "Probability")) {
          return yield* aiError(
            new AiError.InvalidUserInputError({
              description: `This decision model answers only probability decisions, not ${decision._tag}.`,
            }),
          );
        }

        questions[key] = { type: "noul", instructions: decision.instructions };
      }

      const request = HttpClientRequest.post(options.url).pipe(
        HttpClientRequest.bearerToken(Redacted.value(options.apiKey)),
        HttpClientRequest.acceptJson,
        HttpClientRequest.bodyJsonUnsafe({ model: options.model, state, questions }),
      );

      const response = yield* http.execute(request).pipe(
        // A redirect could carry the key to another origin.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(() => transportError(options.url)),
      );

      if (response.status < 200 || response.status >= 300) {
        return yield* aiError(AiError.reasonFromHttpStatus({ status: response.status }));
      }

      const body = yield* decodeResponse(response).pipe(Effect.mapError(() => unreadableResponse));

      const answers: Record<string, DecisionModel.ProviderAnswer> = Object.create(null);

      for (const key of Object.keys(decisions)) {
        const answer = body.answers[key];

        if (answer?.type === "noul" && answer.noul !== undefined) {
          // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- effect's ProviderAnswer is a plain interface with no constructor
          answers[key] = { _tag: "Probability", probability: answer.noul };
        }
      }

      return {
        answers,
        usage: {
          inputTokens: body.usage?.input_tokens,
          outputTokens: body.usage?.output_tokens,
        },
      };
    }),
  });
});
