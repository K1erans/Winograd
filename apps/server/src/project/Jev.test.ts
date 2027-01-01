import { assert, it } from "@effect/vitest";
import { type SecretReference, SecretProviderId } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettings from "../serverSettings.ts";
import * as Jev from "./Jev.ts";

const KEY = "sk-typesafe-fixture-key";

const Input = Schema.Struct({ topic: Schema.String, notes: Schema.Array(Schema.String) });

interface Seen {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

type Reply = (
  request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const responding =
  (response: () => Response): Reply =>
  (request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, response()));

const jevWith = Effect.fn("test.jevWith")(function* (harness: {
  readonly settings?: { readonly enabled: boolean; readonly apiKey?: string | SecretReference };
  readonly secretRead?: (reference: string) => string | undefined;
  readonly env?: Record<string, string>;
  readonly reply?: Reply;
}) {
  const seen: Array<Seen> = [];

  const client = HttpClient.make((request) => {
    const body = Predicate.isTagged(request.body, "Uint8Array")
      ? request.body.body
      : new Uint8Array();

    seen.push({
      url: request.url,
      authorization: request.headers["authorization"],
      body: JSON.parse(new TextDecoder().decode(body)),
    });

    return (harness.reply ?? (() => Effect.never))(request);
  });

  const layer = Jev.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, client),
        ServerSettings.layerTest({
          projectRouting: {
            enabled: harness.settings?.enabled ?? true,
            apiKey: harness.settings?.apiKey ?? KEY,
          },
        }),
        Layer.mock(SecretResolver.SecretResolver)({
          read: (references) =>
            Effect.succeed(
              references.map((reference) => harness.secretRead?.(reference.reference)),
            ),
          label: () => Effect.succeed("Vault"),
        }),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: harness.env ?? {} })),
      ),
    ),
  );

  const jev = yield* Jev.Jev.pipe(Effect.provide(layer));

  const ask = () =>
    jev.ask({
      apiKey: Redacted.make(KEY),
      input: Input,
      value: { topic: "billing", notes: ["invoices"] },
      statements: [
        { key: "a", instructions: "The topic in `topic` is about money." },
        { key: "b", instructions: "The notes in `notes` mention a person." },
      ],
      timeout: "4 seconds",
    });

  return { jev, ask, seen };
});

const failureOf = <A>(effect: Effect.Effect<A, Jev.JevCallError>) =>
  Effect.flip(effect).pipe(Effect.map(({ reason }) => reason));

it.effect(
  "sends the input and every statement in one authorized call, and returns what Jev answered",
  () =>
    Effect.gen(function* () {
      const { ask, seen } = yield* jevWith({
        reply: responding(() =>
          Response.json({
            answers: { a: { type: "noul", noul: 0.81 } },
            usage: { input_tokens: 3 },
          }),
        ),
      });

      const answers = yield* ask();

      assert.deepEqual([...answers], [["a", 0.81]]);
      assert.lengthOf(seen, 1);
      assert.equal(seen[0]?.url, "https://api.typesafe.ai/v1/systemone");
      assert.equal(seen[0]?.authorization, `Bearer ${KEY}`);
      assert.deepEqual(seen[0]?.body, {
        model: "jev-latest",
        state: { topic: "billing", notes: ["invoices"] },
        questions: {
          a: { type: "noul", instructions: "The topic in `topic` is about money." },
          b: { type: "noul", instructions: "The notes in `notes` mention a person." },
        },
      });
    }),
);

it.effect("sends to the System One URL set in the environment", () =>
  Effect.gen(function* () {
    const { ask, seen } = yield* jevWith({
      env: { T3CODE_TYPESAFE_URL: "http://127.0.0.1:4555/v1/systemone" },
      reply: responding(() => Response.json({ answers: {} })),
    });

    yield* ask();

    assert.equal(seen[0]?.url, "http://127.0.0.1:4555/v1/systemone");
  }),
);

it.effect.each([401, 403] as const)("reports a rejected key for a %s", (status) =>
  Effect.gen(function* () {
    const { ask } = yield* jevWith({
      reply: responding(() => Response.json({ error: KEY }, { status })),
    });

    assert.equal(yield* failureOf(ask()), "keyRejected");
  }),
);

it.effect.each([
  {
    name: "a server error",
    reply: responding(() => Response.json({ error: "down" }, { status: 500 })),
  },
  { name: "a reply that is not JSON", reply: responding(() => new Response("<html>")) },
  {
    name: "a reply of the wrong shape",
    reply: responding(() => Response.json({ answers: "none" })),
  },
  {
    name: "a transport failure",
    reply: ((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause: new Error("refused") }),
        }),
      )) satisfies Reply,
  },
  { name: "a defect", reply: (() => Effect.die(new Error("boom"))) satisfies Reply },
])("treats $name as unavailable", ({ reply }) =>
  Effect.gen(function* () {
    const { ask } = yield* jevWith({ reply });

    assert.equal(yield* failureOf(ask()), "unavailable");
  }),
);

it.effect("treats a call that outlasts its timeout as unavailable", () =>
  Effect.gen(function* () {
    const { ask, seen } = yield* jevWith({});

    const fiber = yield* Effect.forkChild(failureOf(ask()));

    yield* TestClock.adjust("5 seconds");

    assert.equal(yield* Fiber.join(fiber), "unavailable");
    assert.lengthOf(seen, 1);
  }),
);

it.effect("is ready with the trimmed key while routing is on", () =>
  Effect.gen(function* () {
    const { jev } = yield* jevWith({ settings: { enabled: true, apiKey: `  ${KEY}  ` } });

    const key = Jev.JevAccess.$match(yield* jev.access, {
      Ready: ({ apiKey }) => Redacted.value(apiKey),
      Skipped: ({ reason }) => reason,
    });

    assert.equal(key, KEY);
  }),
);

it.effect("is skipped while routing is off, or without a usable key", () =>
  Effect.gen(function* () {
    const off = yield* jevWith({ settings: { enabled: false } });
    const blank = yield* jevWith({ settings: { enabled: true, apiKey: "   " } });

    const unreadable = yield* jevWith({
      settings: {
        enabled: true,
        apiKey: { provider: SecretProviderId.make("vault"), reference: "typesafe/key" },
      },
      secretRead: () => undefined,
    });

    assert.deepEqual(yield* off.jev.access, Jev.JevAccess.Skipped({ reason: "disabled" }));
    assert.deepEqual(yield* blank.jev.access, Jev.JevAccess.Skipped({ reason: "missingKey" }));
    assert.deepEqual(yield* unreadable.jev.access, Jev.JevAccess.Skipped({ reason: "missingKey" }));
  }),
);
