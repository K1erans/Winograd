import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
// The CLI catalog honors ignored/disabled skills and nested plugin skills that flat scans miss.
import type { ServerProviderSkill } from "@t3tools/contracts";
import type { GrokSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { grokProbeEnvironment } from "./probeEnvironment.ts";
import { Predicate } from "effect";

const GROK_SKILLS_PROBE_TIMEOUT_MS = 4_000;

// The composer's chip rule, anchored to the message start, so `$25` never names a skill.
const LEADING_SKILL_MENTION = new RegExp(`^\\s*${SKILL_MENTION_PATTERN.source}`, "u");

/** A message opening with a mention, such as `deploy` and ` ship it` for `$deploy ship it`. */
export function leadingGrokSkillMention(
  text: string,
): { readonly name: string; readonly rest: string } | undefined {
  const match = LEADING_SKILL_MENTION.exec(text);

  if (match?.[2] === undefined) return undefined;

  return { name: match[2], rest: text.slice(match[0].length) };
}

/**
 * Grok expands only a leading `/name`, while the `$` picker inserts `$name` from the
 * `grok inspect` catalog. Ask that catalog again so other `$` text is left alone, and
 * leave a skill turned off in Settings as plain text.
 */
export const rewriteGrokSkillMention = (
  text: string,
  input: {
    readonly settings: Pick<GrokSettings, "binaryPath">;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | undefined;
    readonly disabledSkills: ReadonlyArray<string> | undefined;
  },
) => {
  const mention = leadingGrokSkillMention(text);

  if (mention === undefined || input.disabledSkills?.includes(mention.name) === true) {
    return Effect.succeed(text);
  }

  return discoverGrokSkills(input.settings, input.environment, input.cwd).pipe(
    Effect.map((skills) =>
      skills.some((skill) => skill.enabled && skill.name === mention.name)
        ? `/${mention.name}${mention.rest}`
        : text,
    ),
    Effect.orElseSucceed(() => text),
  );
};

class GrokSkillsProbeError extends Schema.TaggedError<GrokSkillsProbeError>()(
  "GrokSkillsProbeError",
  {
    stage: Schema.Literals(["spawn", "timeout", "exit", "decode"]),
    cwd: Schema.optional(Schema.String),
    exitCode: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const location = this.cwd === undefined ? "" : ` for '${this.cwd}'`;
    const exitCode = this.exitCode === undefined ? "" : ` with exit code ${this.exitCode}`;

    return `\`grok inspect --json\` failed during ${this.stage}${location}${exitCode}.`;
  }
}

const GrokInspectSkillSourceSchema = Schema.Struct({
  type: Schema.optional(Schema.Unknown),
  path: Schema.optional(Schema.Unknown),
});

const GrokInspectSkillEntrySchema = Schema.Struct({
  name: Schema.optional(Schema.Unknown),
  description: Schema.optional(Schema.Unknown),
  userInvocable: Schema.optional(Schema.Unknown),
  source: Schema.optional(Schema.Unknown),
});

const GrokInspectOutputSchema = Schema.Struct({
  skills: Schema.Array(Schema.Unknown),
});

const decodeGrokInspectOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(GrokInspectOutputSchema),
);

const decodeGrokInspectSkillEntry = Schema.decodeUnknownOption(GrokInspectSkillEntrySchema);
const decodeGrokInspectSkillSource = Schema.decodeUnknownOption(GrokInspectSkillSourceSchema);

interface ServerProviderSkillDraft {
  name: string;
  path: string;
  enabled: boolean;
  scope?: string;
  description?: string;
}

function decodeGrokInspectSkills(stdout: string): ReadonlyArray<ServerProviderSkill> | undefined {
  const decodedOutput = decodeGrokInspectOutput(stdout);

  if (Option.isNone(decodedOutput)) {
    return undefined;
  }

  const skillsByName = new Map<string, ServerProviderSkill>();

  for (const entry of decodedOutput.value.skills) {
    const decodedEntry = decodeGrokInspectSkillEntry(entry);

    if (Option.isNone(decodedEntry)) {
      continue;
    }

    const record = decodedEntry.value;
    const name = Predicate.isString(record.name) ? record.name.trim() : "";
    const decodedSource = decodeGrokInspectSkillSource(record.source);
    const source = Option.isSome(decodedSource) ? decodedSource.value : undefined;
    const path = Predicate.isString(source?.path) ? source.path.trim() : "";

    if (!name || !path) {
      continue;
    }

    const scope = Predicate.isString(source?.type) ? source.type.trim() : "";
    const description = Predicate.isString(record.description) ? record.description.trim() : "";

    const skill: ServerProviderSkillDraft = {
      name,
      path,
      enabled: record.userInvocable !== false,
    };

    if (scope) {
      skill.scope = scope;
    }

    if (description) {
      skill.description = description;
    }

    skillsByName.set(name, skill);
  }

  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

export const discoverGrokSkills = Effect.fn("discoverGrokSkills")(function* (
  grokSettings: Pick<GrokSettings, "binaryPath">,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
) {
  const command = grokSettings.binaryPath || "grok";
  const probeEnvironment = grokProbeEnvironment(environment);

  const inspectResult = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(command, ["inspect", "--json"], {
      env: probeEnvironment,
    });

    return yield* spawnAndCollect(
      command,
      ChildProcess.make(
        spawnCommand.command,
        spawnCommand.args,
        cwd
          ? { cwd, env: probeEnvironment, shell: spawnCommand.shell }
          : { env: probeEnvironment, shell: spawnCommand.shell },
      ),
    );
  }).pipe(
    Effect.mapError(
      (cause) =>
        new GrokSkillsProbeError(cwd ? { stage: "spawn", cwd, cause } : { stage: "spawn", cause }),
    ),
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("grok", GROK_SKILLS_PROBE_TIMEOUT_MS, environment),
    ),
  );

  if (Option.isNone(inspectResult)) {
    return yield* new GrokSkillsProbeError(cwd ? { stage: "timeout", cwd } : { stage: "timeout" });
  }

  const output = inspectResult.value;

  if (output.code !== 0) {
    return yield* new GrokSkillsProbeError(
      cwd
        ? { stage: "exit", cwd, exitCode: output.code }
        : { stage: "exit", exitCode: output.code },
    );
  }

  const skills = decodeGrokInspectSkills(output.stdout);

  if (!skills) {
    return yield* new GrokSkillsProbeError(cwd ? { stage: "decode", cwd } : { stage: "decode" });
  }

  return skills;
});
