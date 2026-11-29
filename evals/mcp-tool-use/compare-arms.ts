#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * `pnpm mcp-tool-use:compare <results.jsonl>... [--model <id>]`: per case and arm, pass rate and
 * forge spend. Rows are regraded with this checkout's cases. Cache writes are priced as reads, so
 * run order does not pick the cheaper arm; only Claude agents are priced.
 */
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  gradeSample,
  McpToolUseCase,
  modelRequests,
  pastedText,
  PRICES,
  worldFilePaths,
} from "./run.ts";

const { values, positionals } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "string", default: "claude-sonnet-5-5" },
    // Rows from before shellModel was recorded: the shell model they ran with (the runner's default).
    "shell-model": { type: "string", default: "claude-haiku-5-5" },
    cases: {
      type: "string",
      default: new URL("./cases/pr-tools-vs-cli.ndjson", import.meta.url).pathname,
    },
  },
});

const decodeCase = Schema.decodeUnknownSync(Schema.fromJsonString(McpToolUseCase));

const cases = new Map(
  NodeFS.readFileSync(values.cases, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => decodeCase(line))
    .map((testCase) => [testCase.id, testCase]),
);

const UsageSchema = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  cacheWrite: Schema.Number,
  cacheRead: Schema.Number,
});

type Usage = typeof UsageSchema.Type;

const CallSchema = Schema.Struct({
  step: Schema.Number,
  tool: Schema.String,
  input: Schema.Json,
  id: Schema.optionalKey(Schema.String),
  failed: Schema.optionalKey(Schema.Boolean),
  output: Schema.optionalKey(Schema.String),
});

type Call = typeof CallSchema.Type;

const RowSchema = Schema.Struct({
  id: Schema.String,
  arm: Schema.optional(Schema.String),
  pass: Schema.Boolean,
  error: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  finalText: Schema.optional(Schema.String),
  linked: Schema.optional(Schema.Array(Schema.String)),
  cwd: Schema.optional(Schema.String),
  launchers: Schema.optional(Schema.Array(Schema.String)),
  stopReason: Schema.optional(Schema.String),
  calls: Schema.optional(Schema.Array(CallSchema)),
  modelCalls: Schema.optional(Schema.Number),
  shellModel: Schema.optional(Schema.String),
  usage: UsageSchema,
  shellUsage: UsageSchema,
});

type Row = typeof RowSchema.Type;

const decodeRow = Schema.decodeUnknownSync(Schema.fromJsonString(RowSchema));

const FORGE_TOOL =
  /^(pull_request_\w+|ci_logs|ci_rerun|(un)?watch_pull_request|(un)?link_pull_requests?|list_thread_pull_requests)$/;

const FORGE_COMMAND = /(^|[\s;&|(`$])(gh|cafe|glab|tea|src)\s|api\.github\.com|git\.cafe\/api/;

const command = (call: Call) =>
  call.tool === "Bash" &&
  Predicate.isObject(call.input) &&
  "command" in call.input &&
  call.input.command !== undefined &&
  call.input.command !== null
    ? String(call.input.command)
    : "";

const isForge = (call: Call) => FORGE_TOOL.test(call.tool) || FORGE_COMMAND.test(command(call));

const sleepSeconds = (call: Call) =>
  [...command(call).matchAll(/\bsleep\s+(\d+)/g)].reduce((sum, [, s]) => sum + Number(s), 0) +
  (call.tool === "sleep" || call.tool === "Monitor" ? 60 : 0);

const PRICE_MAP: ReadonlyMap<string, Usage> = new Map(Object.entries(PRICES));

const price = (usage: Usage, model: string) => {
  const rates = PRICE_MAP.get(model);

  if (rates === undefined) return Number.NaN;

  return (
    (usage.input * rates.input +
      usage.output * rates.output +
      usage.cacheWrite * rates.cacheRead +
      usage.cacheRead * rates.cacheRead) /
    1e6
  );
};

type MutableSampleRun = {
  calls: ReadonlyArray<Call>;
  text: string;
  stopReason: string;
  finalText?: string;
  linked?: ReadonlyArray<string>;
  cwd?: string;
  launchers?: ReadonlyArray<string>;
};

const graded = positionals.flatMap((file) =>
  NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => decodeRow(line))
    .filter((row) => row.error === undefined)
    .map((row) => {
      const testCase = cases.get(row.id);

      if (testCase === undefined) return undefined;
      const expect = row.arm === "raw" ? (testCase.expectRaw ?? testCase.expect) : testCase.expect;

      const sampleRun: MutableSampleRun = {
        calls: row.calls ?? [],
        text: row.text ?? "",
        stopReason: row.stopReason ?? "",
      };

      if (row.finalText !== undefined) sampleRun.finalText = row.finalText;

      if (row.linked !== undefined) sampleRun.linked = row.linked;

      if (row.cwd !== undefined) sampleRun.cwd = row.cwd;

      if (row.launchers !== undefined) sampleRun.launchers = row.launchers;

      const checks = gradeSample(expect, sampleRun, pastedText(testCase), worldFilePaths(testCase));

      return { ...row, pass: checks.every((check) => check.pass) };
    }),
);

// A row whose case is not in --cases cannot be regraded, so it stays out of every number.
const rows: Array<Row> = graded.filter((row) => row !== undefined);
const unmatched = graded.length - rows.length;

type Stats = {
  n: number;
  pass: number;
  steps: number;
  forge: number;
  failed: number;
  bytes: number;
  sleep: number;
  help: number;
  tokens: number;
  cost: number;
};

const empty = (): Stats => ({
  n: 0,
  pass: 0,
  steps: 0,
  forge: 0,
  failed: 0,
  bytes: 0,
  sleep: 0,
  help: 0,
  tokens: 0,
  cost: 0,
});

const add = (stats: Stats, row: Row) => {
  const calls = row.calls ?? [];
  const forge = calls.filter(isForge);
  stats.n++;

  if (row.pass) stats.pass++;
  stats.steps += modelRequests(row);
  stats.forge += forge.length;
  stats.failed += forge.filter((call) => call.failed === true).length;
  stats.bytes += forge.reduce((sum, call) => sum + (call.output?.length ?? 0), 0);
  stats.sleep += calls.reduce((sum, call) => sum + sleepSeconds(call), 0);
  stats.help += forge.filter((call) => /--help\b|\shelp\s*$/.test(command(call))).length;
  stats.tokens += row.usage.input + row.usage.cacheWrite + row.usage.cacheRead + row.usage.output;
  stats.cost +=
    price(row.usage, values.model) + price(row.shellUsage, row.shellModel ?? values["shell-model"]);
};

const byCase = new Map<string, Map<string, Stats>>();
const totals = new Map<string, Stats>();

for (const row of rows) {
  const arm = row.arm ?? "tools";
  const perArm = byCase.get(row.id) ?? new Map<string, Stats>();
  byCase.set(row.id, perArm);
  const stats = perArm.get(arm) ?? empty();
  perArm.set(arm, stats);
  add(stats, row);
  const total = totals.get(arm) ?? empty();
  totals.set(arm, total);
  add(total, row);
}

const mean = (value: number, n: number, digits = 1) =>
  n === 0 ? "-" : (value / n).toFixed(digits);

const cells = (s: Stats) =>
  [
    `${s.pass}/${s.n}`,
    mean(s.steps, s.n),
    mean(s.forge, s.n),
    mean(s.failed, s.n),
    mean(s.bytes / 1024, s.n),
    mean(s.sleep, s.n, 0),
    mean(s.help, s.n),
    mean(s.tokens / 1000, s.n, 0),
    Number.isNaN(s.cost) ? "-" : `$${mean(s.cost, s.n, 3)}`,
  ].join(" | ");

const header =
  "| case | arm | pass | model calls | forge calls | failed | forge KB | sleep s | --help | ktokens | $/sample |";

console.log(
  `# Tools vs raw CLI (${values.model})\n\nMeans per sample.${unmatched > 0 ? ` Left out ${unmatched} rows whose case is not in ${values.cases}.` : ""}\n\n${header}`,
);

console.log(`| --- | --- | ${Array.from({ length: 9 }, () => "---").join(" | ")} |`);

for (const [id, perArm] of [...byCase].toSorted(([a], [b]) => a.localeCompare(b))) {
  for (const [arm, stats] of [...perArm].toSorted(([a], [b]) => b.localeCompare(a)))
    console.log(`| ${id} | ${arm} | ${cells(stats)} |`);
}

console.log("\n## All cases\n");

console.log(
  `${header.replace("| case ", "")}\n| --- | ${Array.from({ length: 9 }, () => "---").join(" | ")} |`,
);

const arms = [...totals].toSorted(([a], [b]) => b.localeCompare(a));

for (const [arm, stats] of arms) console.log(`| ${arm} | ${cells(stats)} |`);

console.log("");

for (const [arm, stats] of arms) {
  if (Number.isNaN(stats.cost) || stats.pass === 0) continue;
  console.log(`- ${arm}: cost per passing sample $${(stats.cost / stats.pass).toFixed(3)}`);
}
