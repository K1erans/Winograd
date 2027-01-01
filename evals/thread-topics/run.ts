#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CodexTextGeneration from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { threadTopicEvaluationCases } from "./cases.ts";
import { gradeTopicGroups } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string" },
    case: { type: "string", multiple: true },
    out: { type: "string" },
    baseline: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});

if (!values.model || !values.out)
  throw new Error("Use --model <configured-model> --out <directory>.");

for (const id of values.case ?? []) {
  if (!threadTopicEvaluationCases.some((fixture) => fixture.id === id)) {
    throw new Error(`Unknown case id: ${id}.`);
  }
}

const samples = Number(values.samples);

if (!Number.isInteger(samples) || samples < 1) throw new Error("Use --samples <positive integer>.");

const model = values.model;
const outputDirectory = values.out;

const Rows = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      sample: Schema.Number,
      pass: Schema.Boolean,
      failures: Schema.Array(Schema.String),
      groups: Schema.Unknown,
      latencyMs: Schema.Number,
    }),
  ),
);

const decodeRows = Schema.decodeUnknownEffect(Rows);
const encodeRows = Schema.encodeEffect(Rows);
const decodeSettings = Schema.decodeUnknownEffect(CodexSettings);

const passRate = (rows: ReadonlyArray<{ pass: boolean }>) =>
  rows.filter((row) => row.pass).length / rows.length;

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-topic-evaluation-" });

    const generation = yield* CodexTextGeneration.makeCodexTextGeneration(
      yield* decodeSettings({}),
    );

    const baseline = values.baseline
      ? yield* fs.readFileString(values.baseline).pipe(Effect.flatMap(decodeRows))
      : [];

    const rows: Array<(typeof Rows.Type)[number]> = [];

    for (const fixture of threadTopicEvaluationCases) {
      if (values.case?.length && !values.case.includes(fixture.id)) continue;

      for (let sample = 1; sample <= samples; sample++) {
        const [elapsed, outcome] = yield* generation
          .generateThreadTopics({
            cwd,
            topics: fixture.topics,
            threads: fixture.threads,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
          })
          .pipe(
            Effect.match({
              onFailure: (error) => ({
                groups: [],
                failures: [`generation failed: ${error.detail}`],
              }),
              onSuccess: (generated) => ({
                groups: generated.groups,
                failures: gradeTopicGroups(fixture, generated),
              }),
            }),
            Effect.timed,
          );

        rows.push({
          id: fixture.id,
          sample,
          pass: outcome.failures.length === 0,
          failures: outcome.failures,
          groups: outcome.groups,
          latencyMs: Duration.toMillis(elapsed),
        });
      }
    }

    const summary = [
      `# Thread topics, ${model}, ${samples} sample(s) per case`,
      "",
      "A case fails when half or more of its samples fail.",
      "",
      "| Case | Passed | Result | Baseline |",
      "| --- | --- | --- | --- |",
      ...[...new Set(rows.map((row) => row.id))].map((id) => {
        const own = rows.filter((row) => row.id === id);
        const earlier = baseline.filter((row) => row.id === id);

        return `| ${id} | ${own.filter((row) => row.pass).length}/${own.length} | ${passRate(own) > 0.5 ? "pass" : "FAIL"} | ${earlier.length > 0 ? `${earlier.filter((row) => row.pass).length}/${earlier.length}` : "-"} |`;
      }),
      "",
      ...rows.flatMap((row) =>
        row.pass ? [] : [`- ${row.id} sample ${row.sample}: ${row.failures.join("; ")}`],
      ),
      "",
    ].join("\n");

    yield* fs.makeDirectory(outputDirectory, { recursive: true });
    yield* fs.writeFileString(path.join(outputDirectory, "results.json"), yield* encodeRows(rows));
    yield* fs.writeFileString(path.join(outputDirectory, "summary.md"), summary);
    yield* Effect.log(`Wrote ${rows.length} samples to ${outputDirectory}.\n${summary}`);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-topic-evaluation-state-" }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
      ),
    ),
    Effect.scoped,
  ),
);
