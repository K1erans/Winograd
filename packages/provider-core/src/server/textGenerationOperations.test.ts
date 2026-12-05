import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

// regression: #23726 a reply that echoes the schema key replaced the seed title with "title"
it.effect("fails a thread title reply that is only the schema key", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) =>
      decodeJsonReply(request, "Stub", '{"title":"title","needsRefinement":false}'),
    );

    const outcome = yield* textGeneration
      .generateThreadTitle({
        cwd: process.cwd(),
        message: "$implement Issue #140",
        modelSelection: {
          instanceId: ProviderInstanceId.make("pi"),
          model: "anthropic/claude-haiku-4-5",
        },
      })
      .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }));

    assert.instanceOf(outcome, TextGenerationError);
    assert.strictEqual(outcome.operation, "generateThreadTitle");
  }),
);

const topicsInput = {
  cwd: "/home/user/acme-app",
  modelSelection: {
    instanceId: ProviderInstanceId.make("pi"),
    model: "anthropic/claude-haiku-4-5",
  },
  topics: [{ id: "topic-a", name: "Billing export", summary: "Ship the CSV billing export" }],
  threads: [
    { id: "thread-1", title: "Export button copy", excerpt: "Reword the export button label" },
    { id: "thread-2", title: "CSV column order" },
  ],
};

const generateTopics = (reply: string) => {
  const prompts: string[] = [];

  const textGeneration = fromRunner("Stub", (request) => {
    prompts.push(request.prompt);

    return decodeJsonReply(request, "Stub", reply);
  });

  return {
    prompts,
    outcome: textGeneration
      .generateThreadTopics(topicsInput)
      .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result })),
  };
};

it.effect("asks for topics with every thread and topic from the input and nothing else", () =>
  Effect.gen(function* () {
    const { prompts, outcome } = generateTopics('{"groups":[]}');
    yield* outcome;

    assert.strictEqual(prompts.length, 1);

    for (const text of [
      "topic-a",
      "Billing export",
      "Ship the CSV billing export",
      "thread-1",
      "Export button copy",
      "Reword the export button label",
      "thread-2",
      "CSV column order",
    ]) {
      assert.include(prompts[0], text);
    }

    assert.notInclude(prompts[0], "acme");
    assert.include(prompts[0], "groups");
  }),
);

it.effect("decodes a grouping reply", () =>
  Effect.gen(function* () {
    const { outcome } = generateTopics(
      '{"groups":[{"topicId":"topic-a","name":"Billing export","summary":"Ship the export","threadIds":["thread-1"]},{"topicId":null,"name":"CSV order","summary":"Fix column order","threadIds":["thread-2","thread-3"]}]}',
    );

    assert.deepStrictEqual(yield* outcome, {
      groups: [
        {
          topicId: "topic-a",
          name: "Billing export",
          summary: "Ship the export",
          threadIds: ["thread-1"],
        },
        {
          topicId: null,
          name: "CSV order",
          summary: "Fix column order",
          threadIds: ["thread-2", "thread-3"],
        },
      ],
    });
  }),
);

it.effect("treats a reply without groups as no groups, and a group without topicId as new", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* generateTopics("{}").outcome, { groups: [] });

    assert.deepStrictEqual(
      yield* generateTopics('{"groups":[{"name":"N","summary":"S","threadIds":["a","b"]}]}')
        .outcome,
      { groups: [{ topicId: null, name: "N", summary: "S", threadIds: ["a", "b"] }] },
    );
  }),
);

it.effect("fails a reply that does not match the grouping shape", () =>
  Effect.gen(function* () {
    const outcome = yield* generateTopics('{"groups":[{"topicId":null,"name":"N"}]}').outcome;

    assert.instanceOf(outcome, TextGenerationError);
    assert.strictEqual(outcome.operation, "generateThreadTopics");
  }),
);
