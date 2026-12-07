import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Decision from "effect/ai/Decision";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TypeSafeDecisionModel from "./TypeSafeDecisionModel.ts";

export const JEV_MATCH_THRESHOLD = 0.7;
export const JEV_MAX_STATEMENTS = 24;

export type JevAccess =
  | { readonly _tag: "Ready"; readonly apiKey: Redacted.Redacted<string> }
  | { readonly _tag: "Skipped"; readonly reason: "disabled" | "missingKey" | "unavailable" };

export const JevAccess = Data.taggedEnum<JevAccess>();

export class JevCallError extends Schema.TaggedError<JevCallError>()("JevCallError", {
  reason: Schema.Literals(["keyRejected", "unavailable"]),
  /** What went wrong, safe to log: never the key, the request or the reply. */
  category: Schema.String,
}) {}

export interface JevRequest<A> {
  readonly apiKey: Redacted.Redacted<string>;
  readonly input: Schema.Codec<A>;
  readonly value: A;
  readonly statements: ReadonlyArray<{ readonly key: string; readonly instructions: string }>;
  readonly timeout: Duration.Input;
}

/** TypeSafe's Jev, answering how likely each statement about an input is. */
export class Jev extends Context.Service<
  Jev,
  {
    /** Whether Jev may be asked: Chat routing on, with a key. */
    readonly access: Effect.Effect<JevAccess>;
    /** One call of 1 to JEV_MAX_STATEMENTS statements; the probability for each key Jev answered. */
    readonly ask: <A>(
      request: JevRequest<A>,
    ) => Effect.Effect<ReadonlyMap<string, number>, JevCallError>;
  }
>()("wino/project/Jev") {}

/** Points a server at another System One, such as a local fake for a proof run. */
const systemOneUrl = Config.String("T3CODE_TYPESAFE_URL").pipe(
  Config.withDefault(TypeSafeDecisionModel.SYSTEM_ONE_URL),
);

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const url = yield* systemOneUrl.pipe(Effect.orDie);

  const access = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.option);

    if (Option.isNone(settings)) {
      yield* Effect.logWarning("Jev skipped").pipe(
        Effect.annotateLogs({ reason: "unavailable", category: "SettingsUnreadable" }),
      );

      return JevAccess.Skipped({ reason: "unavailable" });
    }

    if (!settings.value.projectRouting.enabled) return JevAccess.Skipped({ reason: "disabled" });

    const key = yield* requireSettingsSecret(secrets, settings.value.projectRouting.apiKey).pipe(
      Effect.option,
    );

    const trimmed = Option.getOrElse(key, () => "").trim();

    return trimmed === ""
      ? JevAccess.Skipped({ reason: "missingKey" })
      : JevAccess.Ready({ apiKey: Redacted.make(trimmed) });
  }).pipe(Effect.withSpan("Jev.access"));

  const decide = Effect.fn("Jev.decide")(function* <A>(request: JevRequest<A>) {
    const definition = Decision.make({
      input: request.input,
      decisions: Object.fromEntries(
        request.statements.map(({ key, instructions }) => [
          key,
          Decision.probability({ instructions }),
        ]),
      ),
    });

    const model = yield* TypeSafeDecisionModel.make({
      apiKey: request.apiKey,
      model: TypeSafeDecisionModel.JEV_MODEL,
      url,
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));

    const { outcomes } = yield* model.decideSettled(definition, { input: request.value });

    return new Map(
      request.statements.flatMap(({ key }): ReadonlyArray<readonly [string, number]> => {
        const outcome = outcomes[key];

        return outcome !== undefined && Result.isSuccess(outcome)
          ? [[key, outcome.success.probability]]
          : [];
      }),
    );
  });

  const ask: Jev["Service"]["ask"] = (request) =>
    request.statements.length === 0
      ? Effect.succeed(new Map())
      : decide(request).pipe(
          Effect.timeoutOption(request.timeout),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(new JevCallError({ reason: "unavailable", category: "Timeout" })),
              onSome: Effect.succeed,
            }),
          ),
          Effect.catchReason("AiError", "AuthenticationError", (reason) =>
            Effect.fail(new JevCallError({ reason: "keyRejected", category: reason._tag })),
          ),
          Effect.catchTags({
            AiError: (error) =>
              Effect.fail(new JevCallError({ reason: "unavailable", category: error.reason._tag })),
          }),
          Effect.catchDefect(() =>
            Effect.fail(new JevCallError({ reason: "unavailable", category: "Defect" })),
          ),
        );

  return Jev.of({ access, ask });
});

export const layer = Layer.effect(Jev, make);
