import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  type ClaudeSettings,
  type ModelCapabilities,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
  type ServerProviderAuth,
  type ServerProviderResetCredits,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as LaunchedChild from "../process/launchedChild.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  query as claudeQuery,
  type AccountInfo as ClaudeAccountInfo,
  type ModelInfo as ClaudeModelInfo,
  type Options as ClaudeQueryOptions,
  type SlashCommand as ClaudeSlashCommand,
  type SDKControlGetUsageResponse,
  type SDKUserMessage,
  type SettingSource,
  type SpawnOptions as ClaudeSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";

import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveClaudeSdkExecutablePath } from "./Drivers/ClaudeExecutable.ts";
import {
  claudeSignedOutMessage,
  hasClaudeManagedMcpConfig,
  buildClaudeEnvironment,
} from "./Drivers/ClaudeHome.ts";
import {
  customClaudeApiEndpointHost,
  discoverClaudeSkills,
  readClaudeSettingsEnv,
} from "./Drivers/ClaudeSkills.ts";
import type { ProviderWorkspaceSnapshot } from "@t3tools/provider-core/server/driver";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import {
  type ClaudeScopedLimitNames,
  claudeUsageResponseToLimits,
  recordClaudeUsageResponse,
} from "./claudeUsageLimits.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  CLAUDE_EFFORT_LEVELS,
  capClaudeCatalogEffort,
  type ClaudeEffortCapSource,
  type ClaudeEffortLevel,
  type ClaudeModelCatalog,
  claudeReportedModels,
  formatClaudeVersionUpgradeMessage,
  resolveClaudeModelsForVersion,
  resolveClaudeUpdateRequiredModels,
  withUltracodeToggle,
} from "./ClaudeModelCatalog.ts";

const DEFAULT_CLAUDE_MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

function claudeProviderModels(
  builtInModels: ReadonlyArray<ServerProviderModel>,
  customModels: ClaudeSettings["customModels"],
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(
    builtInModels,
    customModels,
    DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  ).map((model) =>
    model.isCustom ? { ...model, capabilities: withUltracodeToggle(model.capabilities) } : model,
  );
}

const CLAUDE_PRESENTATION = {
  displayName: "Claude",
  showInteractionModeToggle: true,
  reportsContextWindow: true,
} as const;

function toTitleCaseWords(value: string): string {
  const parts: Array<string> = [];

  for (const part of value.split(/[\s_-]+/g)) {
    if (part.length > 0) {
      parts.push(part[0]!.toUpperCase() + part.slice(1).toLowerCase());
    }
  }

  return parts.join(" ");
}

function claudeSubscriptionLabel(subscriptionType: string | undefined): string | undefined {
  const normalized = subscriptionType?.toLowerCase().replace(/[\s_-]+/g, "");

  if (!normalized) return undefined;

  switch (normalized) {
    case "claudemaxsubscription":
    case "claudemax5xsubscription":
      return "Max";
    case "claudemax20xsubscription":
      return "Ultra";
    case "claudeenterprisesubscription":
      return "Enterprise";
    case "claudeteamsubscription":
      return "Team";
    case "claudeprosubscription":
      return "Pro";
    case "claudefreesubscription":
      return "Free";
    case "max":
    case "maxplan":
    case "max5":
      return "Max";
    case "max20":
      return "Ultra";
    case "enterprise":
      return "Enterprise";
    case "team":
      return "Team";
    case "pro":
      return "Pro";
    case "free":
      return "Free";
    default:
      return toTitleCaseWords(subscriptionType!);
  }
}

function normalizeClaudeAuthMethod(authMethod: string | undefined): string | undefined {
  const normalized = authMethod?.toLowerCase().replace(/[\s_-]+/g, "");

  if (!normalized) return undefined;

  if (
    normalized === "apikey" ||
    normalized === "anthropicapikey" ||
    normalized === "anthropicauthtoken"
  ) {
    return "apiKey";
  }

  return undefined;
}

function formatClaudeSubscriptionAuthLabel(subscriptionType: string): string {
  const subscriptionLabel =
    claudeSubscriptionLabel(subscriptionType) ?? toTitleCaseWords(subscriptionType);

  const normalized = subscriptionLabel.toLowerCase().replace(/[\s_-]+/g, "");

  if (normalized.startsWith("claude") && normalized.endsWith("subscription")) {
    return subscriptionLabel;
  }

  if (normalized.startsWith("claude")) {
    return `${subscriptionLabel} Subscription`;
  }

  if (normalized.endsWith("subscription")) {
    return `Claude ${subscriptionLabel}`;
  }

  return `Claude ${subscriptionLabel} Subscription`;
}

function hasApiKey(apiKeySource: string | undefined): boolean {
  return Boolean(apiKeySource) && apiKeySource !== "none";
}

function claudeAuthMetadata(input: {
  readonly subscriptionType: string | undefined;
  readonly authMethod: string | undefined;
  readonly apiKeySource: string | undefined;
}): { readonly type: string; readonly label: string } | undefined {
  if (normalizeClaudeAuthMethod(input.authMethod) === "apiKey" || hasApiKey(input.apiKeySource)) {
    return {
      type: "apiKey",
      label: "Claude API Key",
    };
  }

  if (input.subscriptionType) {
    return {
      type: input.subscriptionType,
      label: formatClaudeSubscriptionAuthLabel(input.subscriptionType),
    };
  }

  return undefined;
}

function apiProviderAuthMetadata(
  apiProvider: string | undefined,
): { readonly type: string; readonly label: string } | undefined {
  return apiProvider === "bedrock" ? { type: "bedrock", label: "Amazon Bedrock" } : undefined;
}

/** Probe completion only proves Claude started. Only tokenSource: "none" disproves auth. */
function claudeAuthStatus(
  capabilities: Pick<
    ClaudeCapabilitiesProbe,
    "email" | "subscriptionType" | "tokenSource" | "apiKeySource" | "apiProvider"
  >,
): "authenticated" | "unauthenticated" {
  if (capabilities.apiProvider !== undefined && capabilities.apiProvider !== "firstParty") {
    return "authenticated";
  }

  if (capabilities.tokenSource !== "none") return "authenticated";

  // API keys can authenticate with tokenSource: none; also check key and account fields.
  return hasApiKey(capabilities.apiKeySource) || capabilities.email || capabilities.subscriptionType
    ? "authenticated"
    : "unauthenticated";
}

// Bedrock initialization includes backend startup and awsAuthRefresh, taking longer than first-party auth.
const CAPABILITIES_PROBE_TIMEOUT_MS = 25_000;

// Native CLI startup on Windows can exceed the shared probe deadline.
const CLAUDE_VERSION_CHECK_TIMEOUT_MS = 20_000;

const CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES = [
  "user",
  "project",
  "local",
] as const satisfies ReadonlyArray<SettingSource>;

/**
 * The SDK's own spawn forks the whole server on Linux and hands libuv the workspace as cwd, so a
 * mount that stops answering freezes the server. The server's spawner launches the CLI from the
 * process launcher and enters the cwd in the child.
 */
function spawnClaudeProbeThroughLauncher(launch: LaunchedChild.Spawn) {
  return ({ command, args, cwd, env, signal }: ClaudeSpawnOptions) =>
    // The probe ignores stderr.
    // SAFETY: the launcher returns the spawned ChildProcess, which is the process shape the SDK drives.
    launch(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "ignore"] }) as ReturnType<
      NonNullable<ClaudeQueryOptions["spawnClaudeCodeProcess"]>
    >;
}

/** Windows runs CreateProcess on the calling thread, so the probe launches from a launcher thread. */
function spawnClaudeProbeOffThread({ command, args, cwd, env, signal }: ClaudeSpawnOptions) {
  const child = SpawnWorker.spawnPiped(command, args, { cwd, env, signal, windowsHide: true });
  // The probe ignores stderr; drain it so a full pipe cannot stall the CLI.
  child.stderr.resume();

  return child;
}

export function buildClaudeCapabilitiesProbeQueryOptions(input: {
  readonly executablePath: string;
  readonly abortController: AbortController;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string | undefined;
  readonly managedMcpConfig: boolean;
  readonly spawnVia: LaunchedChild.Spawn | "launcher-thread" | undefined;
}): ClaudeQueryOptions {
  const options: ClaudeQueryOptions = {
    persistSession: false,
    pathToClaudeCodeExecutable: input.executablePath,
    abortController: input.abortController,
    settingSources: [...CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES],
    // Keep settings for slash-command discovery, but disable hooks so health checks do not run SessionStart repeatedly.
    settings: { disableAllHooks: true },
    allowedTools: [],
    // Exclude filesystem MCP servers; omit strict mode when managed-mcp.json already excludes them and forbids the flag.
    mcpServers: {},
    env: {
      ...providerProbeEnvironment(input.environment),
      // Disable claude.ai MCP separately; it is discovered outside filesystem config.
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      // Skipping this avoids a Windows tasklist | findstr process tree on every refresh.
      FORCE_CODE_TERMINAL: undefined,
      CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    },
    stderr: () => {},
  };

  if (input.spawnVia === "launcher-thread") {
    options.spawnClaudeCodeProcess = spawnClaudeProbeOffThread;
  } else if (input.spawnVia !== undefined) {
    options.spawnClaudeCodeProcess = spawnClaudeProbeThroughLauncher(input.spawnVia);
  }

  if (!input.managedMcpConfig) options.strictMcpConfig = true;

  if (input.cwd) options.cwd = input.cwd;

  return options;
}

function nonEmptyProbeString(value: string): string | undefined {
  const candidate = value.trim();

  return candidate ? candidate : undefined;
}

export type ClaudeCapabilitiesProbe = {
  readonly email: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly apiKeySource: string | undefined;
  /** OAuth applies only to firstParty; Bedrock uses external AWS credentials and omits subscription/token fields. */
  readonly apiProvider: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly models?: ReadonlyArray<ClaudeModelInfo>;
  /** Undefined means get_usage failed; absent windows on success mean no subscription windows, as with API keys. */
  readonly usage?: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
  readonly usageCheckedAt?: string;
  /** Each settings source's `maxEffortLevel` caps; Claude Code clamps every higher effort. */
  readonly effortCapSources?: ReadonlyArray<ClaudeEffortCapSource>;
};

// `getSettings` exists at runtime but is missing from the SDK's `Query` type, and older CLIs
// reject the control request.
type ClaudeSettingsQuery = {
  readonly getSettings?: () => Promise<{
    readonly effective?: unknown;
    readonly sources?: unknown;
  }>;
};

/** A settings object's fields stay `unknown` until each is checked. */
interface ClaudeEffortSettings {
  readonly maxEffortLevel?: unknown;
  readonly modelSettings?: unknown;
}

interface ClaudeSettingsSourceEntry {
  readonly settings?: unknown;
}

function isClaudeEffortSettings(value: unknown): value is ClaudeEffortSettings {
  return Predicate.isObjectOrArray(value);
}

function isClaudeSettingsSourceEntry(value: unknown): value is ClaudeSettingsSourceEntry {
  return Predicate.isObjectOrArray(value);
}

function isClaudeEffortLevel(value: unknown): value is ClaudeEffortLevel {
  return CLAUDE_EFFORT_LEVELS.some((level) => level === value);
}

function parseClaudeEffortCapSource(
  settings: ClaudeEffortSettings | undefined,
): ClaudeEffortCapSource | undefined {
  if (settings === undefined) return undefined;

  const { modelSettings } = settings;
  const level = isClaudeEffortLevel(settings.maxEffortLevel) ? settings.maxEffortLevel : undefined;
  const levels = new Map<string, ClaudeEffortLevel>();

  if (Predicate.isObjectOrArray(modelSettings)) {
    for (const [model, entry] of Object.entries(modelSettings)) {
      if (isClaudeEffortSettings(entry) && isClaudeEffortLevel(entry.maxEffortLevel)) {
        levels.set(model, entry.maxEffortLevel);
      }
    }
  }

  const modelMaxEffortLevels = levels.size > 0 ? levels : undefined;

  if (!level && !modelMaxEffortLevels) return undefined;

  const source: Types.Mutable<ClaudeEffortCapSource> = {};

  if (level) source.maxEffortLevel = level;

  if (modelMaxEffortLevels) source.modelMaxEffortLevels = modelMaxEffortLevels;

  return source;
}

// `sources` holds each settings file's raw settings. CLIs that report only the merged `effective`
// settings are read as a single source.
function parseClaudeEffortCapSources(
  settings: { readonly effective?: unknown; readonly sources?: unknown } | undefined,
): ReadonlyArray<ClaudeEffortCapSource> | undefined {
  const effective = settings?.effective;

  const sources = Array.isArray(settings?.sources)
    ? settings.sources.flatMap((source) => {
        const sourceSettings = isClaudeSettingsSourceEntry(source) ? source.settings : undefined;

        const parsed = parseClaudeEffortCapSource(
          isClaudeEffortSettings(sourceSettings) ? sourceSettings : undefined,
        );

        return parsed ? [parsed] : [];
      })
    : [
        parseClaudeEffortCapSource(isClaudeEffortSettings(effective) ? effective : undefined),
      ].filter((source) => source !== undefined);

  return sources.length > 0 ? sources : undefined;
}

function parseClaudeInitializationCommands(
  commands: ReadonlyArray<ClaudeSlashCommand> | undefined,
): ReadonlyArray<ServerProviderSlashCommand> {
  return dedupeSlashCommands(
    (commands ?? []).flatMap((command) => {
      const name = nonEmptyProbeString(command.name);

      if (!name) {
        return [];
      }

      const description = nonEmptyProbeString(command.description);
      const argumentHint = nonEmptyProbeString(command.argumentHint);

      const slashCommand: Types.Mutable<ServerProviderSlashCommand> = { name };

      if (description) slashCommand.description = description;

      if (argumentHint) slashCommand.input = { hint: argumentHint };

      return [slashCommand];
    }),
  );
}

function dedupeSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const commandsByName = new Map<string, ServerProviderSlashCommand>();

  for (const command of commands) {
    const name = nonEmptyProbeString(command.name);

    if (!name) {
      continue;
    }

    const key = name.toLowerCase();
    const existing = commandsByName.get(key);

    if (!existing) {
      commandsByName.set(key, {
        ...command,
        name,
      });
      continue;
    }

    const merged: Types.Mutable<ServerProviderSlashCommand> = { ...existing };

    if (!existing.description && command.description) merged.description = command.description;

    if (!existing.input?.hint && command.input?.hint) merged.input = { hint: command.input.hint };

    commandsByName.set(key, merged);
  }

  return [...commandsByName.values()];
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * With gateway model discovery on, Claude Code refreshes its model cache in the background after
 * initialization, so the probe subprocess outlives init by Claude Code's discovery timeout.
 */
interface ClaudeGatewayDiscoveryEnvironment {
  readonly ANTHROPIC_BASE_URL?: unknown;
  readonly CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY?: unknown;
  readonly CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS?: unknown;
}

function claudeGatewayDiscoveryGraceMs(environment: ClaudeGatewayDiscoveryEnvironment): number {
  const enabled = String(environment.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY ?? "")
    .trim()
    .toLowerCase();

  if (!enabled || enabled === "0" || enabled === "false") return 0;

  if (!String(environment.ANTHROPIC_BASE_URL ?? "").trim()) return 0;
  const configured = Number(environment.CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS);

  return Number.isFinite(configured) && configured > 0 ? configured : 3_000;
}

class ClaudeCapabilitiesProbeSdkError extends Schema.TaggedError<ClaudeCapabilitiesProbeSdkError>()(
  "ClaudeCapabilitiesProbeSdkError",
  { operation: Schema.Literals(["initialize", "usage", "settings"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Claude capability probe ${this.operation} failed.`;
  }
}

/** A never-yielding prompt allows local initialization IPC without sending an Anthropic request. */
const probeClaudeCapabilities = (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  includeStatus: boolean | "usageOnly" = true,
) => {
  const includeUsage = includeStatus !== false;
  const includeSettings = includeStatus === true;
  const abort = new AbortController();

  const abortProbe = Effect.sync(() => {
    if (!abort.signal.aborted) abort.abort();
  });

  return Effect.gen(function* () {
    const claudeEnvironment = yield* buildClaudeEnvironment(claudeSettings, environment);

    const executablePath = yield* resolveClaudeSdkExecutablePath(
      claudeSettings.binaryPath,
      claudeEnvironment,
    );

    const managedMcpConfig = yield* hasClaudeManagedMcpConfig();

    // Workspace and usage-only probes discard models; the machine probe refreshes the shared cache.
    const graceMs = includeSettings
      ? claudeGatewayDiscoveryGraceMs({
          ...claudeEnvironment,
          ...(yield* readClaudeSettingsEnv(claudeSettings, cwd, claudeEnvironment)),
        })
      : 0;

    const platform = yield* HostProcess.Platform;

    const spawnVia = yield* Match.value(platform).pipe(
      Match.when("win32", () => Effect.succeed("launcher-thread" as const)),
      Match.when("linux", () =>
        Effect.gen(function* () {
          return LaunchedChild.makeLaunch(yield* ChildProcessSpawner.ChildProcessSpawner);
        }),
      ),
      Match.orElse(() => Effect.undefined),
    );

    return yield* Effect.tryPromise({
      try: async () => {
        const q = claudeQuery({
          // oxlint-disable-next-line require-yield -- never yields, so no prompt reaches the API
          prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
            await waitForAbortSignal(abort.signal);
          })(),
          options: buildClaudeCapabilitiesProbeQueryOptions({
            executablePath,
            abortController: abort,
            environment: claudeEnvironment,
            cwd,
            managedMcpConfig,
            spawnVia,
          }),
        });

        const init = await q.initializationResult();

        return { q, init, graceMs };
      },
      catch: (cause) => new ClaudeCapabilitiesProbeSdkError({ operation: "initialize", cause }),
    });
  }).pipe(
    Effect.timeout(
      resolveProviderProbeTimeoutMs("claude", CAPABILITIES_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.flatMap(({ q, init, graceMs }) =>
      Effect.gen(function* () {
        // Usage has its own deadline so a slow optional request cannot discard initialization.
        // Only the rate limits are read, so skip the local transcript scan that fills
        // `behaviors`: with a few GB of transcripts it outlasts the deadline.
        // The effort caps are read in parallel under the same deadline; workspace probes skip both.
        const usageCheckedAt = DateTime.formatIso(yield* DateTime.now);
        // SAFETY: ClaudeSettingsQuery only adds an optional method that is checked before it is called.
        const { getSettings } = q as ClaudeSettingsQuery;

        const [usageResult, settingsResult] = yield* Effect.all(
          [
            includeUsage
              ? Effect.tryPromise({
                  try: () =>
                    q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
                      skipBehaviors: true,
                    }),
                  catch: (cause) =>
                    new ClaudeCapabilitiesProbeSdkError({ operation: "usage", cause }),
                }).pipe(Effect.timeout(DEFAULT_TIMEOUT_MS), Effect.result)
              : Effect.undefined,
            includeSettings && getSettings
              ? Effect.tryPromise({
                  try: () => getSettings.call(q),
                  catch: (cause) =>
                    new ClaudeCapabilitiesProbeSdkError({ operation: "settings", cause }),
                }).pipe(Effect.timeout(DEFAULT_TIMEOUT_MS), Effect.result)
              : Effect.undefined,
          ],
          { concurrency: "unbounded" },
        );

        const usage =
          usageResult && Result.isSuccess(usageResult)
            ? {
                rate_limits_available: usageResult.success.rate_limits_available,
                rate_limits: usageResult.success.rate_limits,
              }
            : undefined;

        const effortCapSources = parseClaudeEffortCapSources(
          settingsResult && Result.isSuccess(settingsResult) ? settingsResult.success : undefined,
        );

        // Older CLIs omit `account` from the initialization result.
        const account: ClaudeAccountInfo | undefined = init.account;

        const probe: Types.Mutable<ClaudeCapabilitiesProbe> = {
          email: account?.email,
          subscriptionType: account?.subscriptionType,
          tokenSource: account?.tokenSource,
          apiKeySource: account?.apiKeySource,
          apiProvider: account?.apiProvider,
          slashCommands: parseClaudeInitializationCommands(init.commands),
        };

        if (init.models?.length) probe.models = init.models;

        if (usage) {
          probe.usage = usage;
          probe.usageCheckedAt = usageCheckedAt;
        }

        if (effortCapSources) probe.effortCapSources = effortCapSources;

        return probe;
      }).pipe(
        Effect.tap(() =>
          graceMs > 0
            ? Effect.sleep(graceMs).pipe(Effect.andThen(abortProbe), Effect.forkDetach)
            : abortProbe,
        ),
      ),
    ),
    Effect.onError(() => abortProbe),
    Effect.tapError((error) =>
      Effect.logWarning("Claude capability probe failed.", { errorTag: error._tag }),
    ),
  );
};

type ClaudeCapabilitiesProbeError = Effect.Error<ReturnType<typeof probeClaudeCapabilities>>;

const runClaudeCommand = Effect.fn("runClaudeCommand")(function* (
  claudeSettings: ClaudeSettings,
  args: ReadonlyArray<string>,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
) {
  const claudeEnvironment = yield* buildClaudeEnvironment(claudeSettings, environment);

  const spawnCommand = yield* resolveSpawnCommand(claudeSettings.binaryPath, args, {
    env: claudeEnvironment,
  });

  const command = ChildProcess.make(
    spawnCommand.command,
    spawnCommand.args,
    cwd
      ? { env: claudeEnvironment, shell: spawnCommand.shell, cwd }
      : { env: claudeEnvironment, shell: spawnCommand.shell },
  );

  return yield* spawnAndCollect(claudeSettings.binaryPath, command);
});

export const probeClaudeWorkspaceSnapshot = Effect.fn("probeClaudeWorkspaceSnapshot")(function* (
  claudeSettings: ClaudeSettings,
  machineSnapshot: ServerProvider,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<
  ProviderWorkspaceSnapshot,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  if (!claudeSettings.enabled) return machineSnapshot;
  const skills = yield* discoverClaudeSkills(claudeSettings, cwd, environment);
  const fileSystem = yield* FileSystem.FileSystem;
  // A deleted worktree can never answer the probe. Pending would make clients rescan it forever.
  const cwdExists = yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true));

  const probeResult = cwdExists
    ? yield* probeClaudeCapabilities(claudeSettings, environment, cwd, false).pipe(Effect.result)
    : undefined;

  const capabilities =
    probeResult && Result.isSuccess(probeResult) ? probeResult.success : undefined;

  return {
    ...machineSnapshot,
    skills,
    // With no answer from the workspace (a failed probe or a deleted worktree), the machine
    // probe's commands are the best known list.
    slashCommands: dedupeSlashCommands([
      COMPACT_SLASH_COMMAND,
      ...(capabilities?.slashCommands ?? machineSnapshot.slashCommands),
    ]),
    slashCommandsPending: cwdExists && !capabilities,
  };
});

export const checkClaudeProviderStatus = Effect.fn("checkClaudeProviderStatus")(function* (
  claudeSettings: ClaudeSettings,
  resolveCapabilities?: (
    claudeSettings: ClaudeSettings,
  ) => Effect.Effect<ClaudeCapabilitiesProbe | undefined, ClaudeCapabilitiesProbeError>,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  modelCatalog: ClaudeModelCatalog = BUNDLED_CLAUDE_MODEL_CATALOG,
  /** Shared with the adapter so turn events reuse the scoped-bucket names this probe saw. */
  scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>,
  resolveResetCredits?: (version: string) => Effect.Effect<ServerProviderResetCredits | undefined>,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const resolvedEnvironment = environment ?? process.env;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);

  const allModels = claudeProviderModels(
    modelCatalog.models.map((entry) => entry.model),
    claudeSettings.customModels,
  );

  if (!claudeSettings.enabled) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: false,
      checkedAt,
      models: allModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude is disabled in Winograd settings.",
      },
    });
  }

  const versionProbe = yield* runClaudeCommand(
    claudeSettings,
    ["--version"],
    providerProbeEnvironment(resolvedEnvironment),
    cwd,
  ).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("claude", CLAUDE_VERSION_CHECK_TIMEOUT_MS, resolvedEnvironment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionProbe)) {
    const error = versionProbe.failure;
    yield* Effect.logWarning("Claude Agent CLI health check failed.", {
      errorTag: error._tag,
    });

    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Claude Agent CLI (`claude`) was not found on PATH."
          : "Failed to execute Claude Agent CLI health check.",
      },
    });
  }

  if (Option.isNone(versionProbe.success)) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message:
          "Claude Agent CLI is installed but failed to run. Timed out while running command.",
      },
    });
  }

  const version = versionProbe.success.value;
  const parsedVersion = parseCliVersionResult(version);

  if (version.code !== 0) {
    yield* Effect.logWarning("Claude Agent CLI version probe exited with a non-zero status.", {
      exitCode: version.code,
      stdoutLength: version.stdout.length,
      stderrLength: version.stderr.length,
    });

    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unknown" },
        message: "Claude Agent CLI is installed but failed to run.",
      },
    });
  }

  const updateRequiredModels = resolveClaudeUpdateRequiredModels(modelCatalog, parsedVersion);
  const versionUpgradeMessage = formatClaudeVersionUpgradeMessage(modelCatalog, parsedVersion);

  const probeResult = resolveCapabilities
    ? yield* resolveCapabilities(claudeSettings).pipe(Effect.result)
    : undefined;

  const capabilities =
    probeResult && Result.isSuccess(probeResult) ? probeResult.success : undefined;

  const probeFailure =
    probeResult && Result.isFailure(probeResult) ? probeResult.failure : undefined;

  const { models: reportedModels, hasNonCatalogModels } = claudeReportedModels(
    modelCatalog,
    claudeSettings.customModels,
    capabilities?.models,
  );

  const models = capClaudeCatalogEffort(
    modelCatalog,
    claudeProviderModels(
      [...resolveClaudeModelsForVersion(modelCatalog, parsedVersion), ...reportedModels],
      claudeSettings.customModels,
    ),
    capabilities?.effortCapSources ?? [],
  );

  // Skills are scanned per project when a composer asks (probeClaudeWorkspaceSnapshot), not at startup.
  const skills: ServerProvider["skills"] = [];
  const slashCommands = [COMPACT_SLASH_COMMAND, ...(capabilities?.slashCommands ?? [])];
  const dedupedSlashCommands = dedupeSlashCommands(slashCommands);

  if (!capabilities) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models,
      updateRequiredModels,
      slashCommands: dedupedSlashCommands,
      skills,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "warning",
        auth: { status: "unknown" },
        message: probeFailure
          ? Cause.isTimeoutError(probeFailure)
            ? `Timed out after ${resolveProviderProbeTimeoutMs("claude", CAPABILITIES_PROBE_TIMEOUT_MS, resolvedEnvironment) / 1_000}s while checking Claude account status.`
            : "Claude Agent CLI failed while checking account status."
          : "Could not verify Claude authentication status from initialization result.",
      },
    });
  }

  // First-party account fields cannot verify custom endpoint credentials.
  const baseUrl =
    (yield* readClaudeSettingsEnv(claudeSettings, cwd, resolvedEnvironment)).ANTHROPIC_BASE_URL ??
    resolvedEnvironment.ANTHROPIC_BASE_URL;

  const customApiEndpoint = customClaudeApiEndpointHost(baseUrl) !== undefined;
  const endpoint = customApiEndpoint ? URL.parse(baseUrl?.trim() ?? "")?.origin : undefined;

  if (!customApiEndpoint && claudeAuthStatus(capabilities) === "unauthenticated") {
    const path = yield* Path.Path;

    const configDir = (yield* buildClaudeEnvironment(claudeSettings, resolvedEnvironment))
      .CLAUDE_CONFIG_DIR;

    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models,
      updateRequiredModels,
      slashCommands: dedupedSlashCommands,
      skills,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unauthenticated" },
        message:
          configDir === undefined
            ? "Claude Code is not authenticated. Run `claude auth login` and try again."
            : claudeSignedOutMessage({ configDir, cwd: path.resolve(cwd ?? ".") }),
      },
    });
  }

  // A proxy's ANTHROPIC_AUTH_TOKEN reads as an API key; the endpoint is what the token is for.
  const authMetadata =
    apiProviderAuthMetadata(capabilities.apiProvider) ??
    (customApiEndpoint
      ? endpoint
        ? { type: "customEndpoint", label: "Custom API endpoint", endpoint }
        : { type: "customEndpoint", label: "Custom API endpoint" }
      : undefined) ??
    claudeAuthMetadata({
      subscriptionType: capabilities.subscriptionType,
      authMethod: capabilities.tokenSource,
      apiKeySource: capabilities.apiKeySource,
    });

  const usageCheckedAt = capabilities.usageCheckedAt ?? checkedAt;

  const usageLimits = !capabilities.usage
    ? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })
    : scopedLimitNames
      ? yield* recordClaudeUsageResponse(scopedLimitNames, {
          response: capabilities.usage,
          checkedAt: usageCheckedAt,
        })
      : claudeUsageResponseToLimits({
          response: capabilities.usage,
          checkedAt: usageCheckedAt,
        }).limits;

  const resetCredits =
    resolveResetCredits &&
    capabilities.subscriptionType &&
    !usageLimits.unavailable &&
    parsedVersion
      ? yield* resolveResetCredits(parsedVersion)
      : undefined;

  const authenticatedAuth: Types.Mutable<ServerProviderAuth> = { status: "authenticated" };

  if (capabilities.email) authenticatedAuth.email = capabilities.email;

  if (capabilities.workspaceId) authenticatedAuth.workspaceId = capabilities.workspaceId;

  const readyProbe: Types.Mutable<ProviderProbeResult> = {
    installed: true,
    version: parsedVersion,
    status: "ready",
    auth: { ...authenticatedAuth, ...authMetadata },
    usageLimits: resetCredits ? { ...usageLimits, resetCredits } : usageLimits,
  };

  if (versionUpgradeMessage) readyProbe.message = versionUpgradeMessage;

  const provider = buildServerProvider({
    presentation: CLAUDE_PRESENTATION,
    enabled: claudeSettings.enabled,
    checkedAt,
    models,
    updateRequiredModels,
    slashCommands: dedupedSlashCommands,
    skills,
    probe: readyProbe,
  });

  // Claude Code lists gateway models only while its one gateway cache holds this base URL, and
  // then all of them, including those already configured as custom models.
  return hasNonCatalogModels ? provider : { ...provider, modelsIncomplete: true };
});

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const buildPendingClaudeProvider = Effect.fn("ClaudeProvider.buildPendingClaudeProvider")(
  function* (
    claudeSettings: ClaudeSettings,
    modelCatalog: ClaudeModelCatalog = BUNDLED_CLAUDE_MODEL_CATALOG,
  ): Effect.fn.Return<ServerProviderDraft> {
    const checkedAt = yield* nowIso;

    const models = claudeProviderModels(
      modelCatalog.models.map((entry) => entry.model),
      claudeSettings.customModels,
    );

    if (!claudeSettings.enabled) {
      return buildServerProvider({
        presentation: CLAUDE_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Claude is disabled in Winograd settings.",
        },
      });
    }

    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude provider status has not been checked in this session yet.",
      },
    });
  },
);

export { probeClaudeCapabilities };
