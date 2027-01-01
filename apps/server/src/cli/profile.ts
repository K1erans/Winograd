import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as ServerConfig from "../config.ts";
import { cpuProfileDirConfig } from "../observability/ContinuousCpuProfiler.ts";
import {
  formatCpuProfileSummary,
  summarizeCpuProfileDirectory,
} from "../observability/CpuProfileSummary.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, DurationFromString } from "./config.ts";

const DEFAULT_SINCE_DURATION = Duration.minutes(60);
const DEV_STATE_PLACEHOLDER_URL = new URL("http://localhost");
const encodePrettyJson = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown, { space: 2 }),
);

const hasLiveServer = (statePath: string) =>
  readPersistedServerRuntimeState(statePath).pipe(
    Effect.map((state) => Option.isSome(state) && isProcessAlive(state.value.pid)),
    Effect.orElseSucceed(() => false),
  );

const resolveDefaultCpuProfilesDir = Effect.fn("cli.profile.resolveDefaultDir")(function* (
  explicitBaseDir: Option.Option<string>,
) {
  const envHome = Option.filter(
    yield* Config.String("T3CODE_HOME").pipe(Config.option),
    (value) => value.trim().length > 0,
  );
  const configuredBaseDir = Option.orElse(explicitBaseDir, () => envHome);
  const baseDir = yield* resolveBaseDir(Option.getOrUndefined(configuredBaseDir));
  const userdataPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, {
    baseDirIsExplicit: Option.isSome(configuredBaseDir),
  });
  // A dev server with an implicit home stores captures under `dev`; follow it unless a
  // `userdata` server is running too, matching `resolveSettingsPaths`.
  if (
    Option.isNone(configuredBaseDir) &&
    !(yield* hasLiveServer(userdataPaths.serverRuntimeStatePath))
  ) {
    const devPaths = yield* ServerConfig.deriveServerPaths(baseDir, DEV_STATE_PLACEHOLDER_URL);
    if (yield* hasLiveServer(devPaths.serverRuntimeStatePath)) {
      return devPaths.cpuProfilesDir;
    }
  }
  return userdataPaths.cpuProfilesDir;
});

const profileSummaryCommand = Command.make("summary", {
  baseDir: baseDirFlag,
  dir: Flag.String("dir").pipe(
    Flag.withDescription(
      "Directory containing .cpuprofile window files (overrides T3CODE_CPU_PROFILE_DIR).",
    ),
    Flag.optional,
  ),
  since: Flag.String("since").pipe(
    Flag.withSchema(DurationFromString),
    Flag.withDescription("Include profile windows ending within this duration (default 60m)."),
    Flag.withDefault(DEFAULT_SINCE_DURATION),
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(PositiveInt),
    Flag.withDescription("Number of top functions to show for self and total CPU time."),
    Flag.withDefault(25),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit the aggregated CPU profile summary as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Aggregate recent continuous .cpuprofile windows and rank hot functions by self and total CPU time.",
  ),
  Command.withHandler(
    Effect.fn("cli.profile.summary")(function* (flags) {
      const envProfileDir = yield* cpuProfileDirConfig;
      const explicitDir = Option.getOrUndefined(flags.dir)?.trim();
      const configuredDir =
        explicitDir && explicitDir.length > 0
          ? explicitDir
          : envProfileDir && envProfileDir.trim().length > 0
            ? envProfileDir.trim()
            : undefined;

      const directory = configuredDir ?? (yield* resolveDefaultCpuProfilesDir(flags.baseDir));

      const nowMs = yield* Clock.currentTimeMillis;
      const summary = yield* summarizeCpuProfileDirectory({
        directory,
        nowMs,
        since: flags.since,
        limit: flags.limit,
      });

      if (flags.json) {
        yield* Console.log(yield* encodePrettyJson(summary));
        return;
      }

      if (summary.windows.count === 0) {
        const skippedNote =
          summary.windows.skippedCount > 0
            ? ` Skipped ${summary.windows.skippedCount} unreadable or invalid ${summary.windows.skippedCount === 1 ? "file" : "files"}.`
            : "";
        const hint = summary.directoryExists
          ? ""
          : " Start the server with T3CODE_CONTINUOUS_CPU_PROFILE=1 to capture rolling CPU profiles.";
        yield* Console.log(
          `No CPU profile windows found in ${directory} in the last ${Duration.format(flags.since)}.${skippedNote}${hint}`,
        );
        return;
      }

      yield* Console.log(formatCpuProfileSummary(summary, flags.limit));
    }),
  ),
);

export const profileCommand = Command.make("profile").pipe(
  Command.withDescription("Inspect continuous CPU profile snapshots."),
  Command.withSubcommands([profileSummaryCommand]),
);
