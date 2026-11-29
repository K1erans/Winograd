import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  type CustomModelSetting,
  type ModelCapabilities,
  type ServerProvider,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import type { GrokSettings } from "../settings.ts";
import type * as EffectAcpSchema from "effect-acp/compat";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  createGrokAcpRuntime,
  GROK_DEFAULT_MODEL_SLUG,
  GROK_SUPPORTED_RUNTIME_MODES,
  isValidGrokReasoningEffortToken,
  resolveGrokAcpBaseModelId,
} from "./acpSupport.ts";
import { sessionModelStateFromInitialize } from "@t3tools/provider-acp/server/runtimeModel";
import { discoverGrokSkills } from "./skills.ts";
import { grokProbeEnvironment } from "./probeEnvironment.ts";

const GROK_PRESENTATION = {
  displayName: "Grok",
  supportsConversationRollback: false,
  showInteractionModeToggle: false,
  supportedRuntimeModes: GROK_SUPPORTED_RUNTIME_MODES,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

const VERSION_PROBE_TIMEOUT_MS = 10_000;

// Grok writes the initialize result only after startup work (settings,
// skill discovery, file watching). From a home directory that work measured
// 9-14s on CLI 1.0.52, so an 8s cap records a healthy CLI as a failed probe.
const GROK_ACP_INITIALIZE_TIMEOUT_MS = 20_000;
const GROK_API_KEY_ENV = "XAI_API_KEY";

const GROK_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: GROK_DEFAULT_MODEL_SLUG,
    name: "Grok Build",
    isCustom: false,
    capabilities: EMPTY_CAPABILITIES,
  },
];

export const buildInitialGrokProviderSnapshot = Effect.fn(
  "GrokProviderStatus.buildInitialGrokProviderSnapshot",
)(function* (grokSettings: GrokSettings): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = grokModelsFromSettings(grokSettings.customModels);

  if (!grokSettings.enabled) {
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Grok is disabled in Winograd settings.",
      },
    });
  }

  return buildServerProvider({
    presentation: GROK_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking Grok CLI availability...",
    },
  });
});

function grokModelsFromSettings(
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  builtInModels: ReadonlyArray<ServerProviderModel> = GROK_BUILT_IN_MODELS,
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(builtInModels, customModels ?? [], EMPTY_CAPABILITIES);
}

const decodeString = Schema.decodeUnknownOption(Schema.String);

const GrokReasoningEffortEntrySchema = Schema.Struct({
  value: Schema.optional(Schema.Unknown),
  id: Schema.optional(Schema.Unknown),
  label: Schema.optional(Schema.Unknown),
  description: Schema.optional(Schema.Unknown),
  default: Schema.optional(Schema.Unknown),
  isDefault: Schema.optional(Schema.Unknown),
});

const decodeGrokReasoningEffortEntry = Schema.decodeUnknownOption(GrokReasoningEffortEntrySchema);

function nonEmptyDecodedString(value: Option.Option<string>): string | undefined {
  if (Option.isNone(value)) return undefined;
  const trimmed = value.value.trim();

  return trimmed.length > 0 ? trimmed : undefined;
}

const GROK_EFFORT_RANK = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface GrokReasoningOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly isDefault?: boolean;
}

export interface GrokReasoningOptions {
  readonly options: ReadonlyArray<GrokReasoningOption>;
  readonly currentValue: string | undefined;
}

interface GrokReasoningOptionDraft {
  value: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

export function grokReasoningOptionsFromModel(
  model: EffectAcpSchema.ModelInfo,
): GrokReasoningOptions {
  const meta = model._meta;

  if (!meta || meta.supportsReasoningEffort === false) {
    return { options: [], currentValue: undefined };
  }

  const currentEffort = nonEmptyDecodedString(decodeString(meta.reasoningEffort));
  const advertisedOptions = Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts : [];
  const seen = new Set<string>();

  const options: Array<{
    value: string;
    label: string;
    description?: string;
    advertisedDefault: boolean;
  }> = [];

  for (const rawEntry of advertisedOptions) {
    const decodedEntry = decodeGrokReasoningEffortEntry(rawEntry);

    if (Option.isNone(decodedEntry)) {
      continue;
    }

    const entry = decodedEntry.value;
    const rawValue = nonEmptyDecodedString(decodeString(entry.value));
    const rawId = nonEmptyDecodedString(decodeString(entry.id));

    const value =
      rawValue && isValidGrokReasoningEffortToken(rawValue)
        ? rawValue
        : rawId && isValidGrokReasoningEffortToken(rawId)
          ? rawId
          : undefined;

    if (value === undefined || seen.has(value)) {
      continue;
    }

    seen.add(value);
    const description = nonEmptyDecodedString(decodeString(entry.description));
    const label = nonEmptyDecodedString(decodeString(entry.label)) ?? value;
    const advertisedDefault = entry.default === true || entry.isDefault === true;

    options.push(
      description
        ? { value, label, description, advertisedDefault }
        : { value, label, advertisedDefault },
    );
  }

  const currentValue =
    currentEffort && options.some((option) => option.value === currentEffort)
      ? currentEffort
      : undefined;

  const advertisedDefaults = options.filter((option) => option.advertisedDefault);

  const selectedDefault =
    advertisedDefaults.find((option) => option.value === currentValue)?.value ??
    advertisedDefaults[0]?.value;

  // Grok advertises its strongest level first; pickers and effort bars read lowest to highest.
  const rank = (option: { value: string }) => GROK_EFFORT_RANK.indexOf(option.value);

  if (options.every((option) => rank(option) >= 0)) {
    options.sort((left, right) => rank(left) - rank(right));
  }

  return {
    options: options.map(({ value, label, description }): GrokReasoningOption => {
      const option: GrokReasoningOptionDraft = { value, label };

      if (description) {
        option.description = description;
      }

      if (value === selectedDefault) {
        option.isDefault = true;
      }

      return option;
    }),
    currentValue: currentValue ?? selectedDefault,
  };
}

interface GrokSelectOptionDraft {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
}

interface GrokSelectDescriptorDraft {
  id: "reasoningEffort";
  label: "Reasoning";
  type: "select";
  options: ReadonlyArray<GrokSelectOptionDraft>;
  currentValue?: string;
}

export function buildGrokModelCapabilities(model: EffectAcpSchema.ModelInfo): ModelCapabilities {
  const reasoning = grokReasoningOptionsFromModel(model);

  if (reasoning.options.length === 0) {
    return EMPTY_CAPABILITIES;
  }

  const descriptor: GrokSelectDescriptorDraft = {
    id: "reasoningEffort",
    label: "Reasoning",
    type: "select",
    options: reasoning.options.map((option) => {
      const selectOption: GrokSelectOptionDraft = {
        id: option.value,
        label: option.label,
      };

      if (option.description) {
        selectOption.description = option.description;
      }

      if (option.isDefault) {
        selectOption.isDefault = true;
      }

      return selectOption;
    }),
  };

  if (reasoning.currentValue) {
    descriptor.currentValue = reasoning.currentValue;
  }

  return createModelCapabilities({
    optionDescriptors: [descriptor],
  });
}

function buildGrokModelsFromSessionModelState(
  modelState: EffectAcpSchema.SessionModelState | null | undefined,
): ReadonlyArray<ServerProviderModel> {
  if (!modelState || modelState.availableModels.length === 0) {
    return [];
  }

  const currentModelId = modelState.currentModelId.trim();
  const seen = new Set<string>();

  return modelState.availableModels.flatMap((model): ServerProviderModel[] => {
    const slug = resolveGrokAcpBaseModelId(model.modelId);

    if (!slug || seen.has(slug)) {
      return [];
    }

    seen.add(slug);

    return [
      model.modelId.trim() === currentModelId
        ? {
            slug,
            name: model.name.trim() || slug,
            isCustom: false,
            isDefault: true,
            capabilities: buildGrokModelCapabilities(model),
          }
        : {
            slug,
            name: model.name.trim() || slug,
            isCustom: false,
            capabilities: buildGrokModelCapabilities(model),
          },
    ];
  });
}

export interface GrokModelsCliOutput {
  readonly authenticated: boolean | null;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

/** Exit status is always 0; only output text indicates login state. */
export function parseGrokModelsCliOutput(output: string): GrokModelsCliOutput {
  const authenticated = /you are logged in/i.test(output)
    ? true
    : /not authenticated|not logged in/i.test(output)
      ? false
      : null;

  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];

  for (const line of output.split(/\r?\n/)) {
    const bullet = line.match(/^\s*[*-]\s+(\S+)(.*)$/);

    if (!bullet?.[1]) {
      continue;
    }

    const slug = resolveGrokAcpBaseModelId(bullet[1]);

    if (seen.has(slug)) {
      continue;
    }

    seen.add(slug);
    models.push(
      /\(default\)/i.test(bullet[2] ?? "")
        ? {
            slug,
            name: displayNameFromGrokModelSlug(slug),
            isCustom: false,
            isDefault: true,
            capabilities: EMPTY_CAPABILITIES,
          }
        : {
            slug,
            name: displayNameFromGrokModelSlug(slug),
            isCustom: false,
            capabilities: EMPTY_CAPABILITIES,
          },
    );
  }

  return { authenticated, models };
}

function displayNameFromGrokModelSlug(slug: string): string {
  return slug
    .split(/[-_]/g)
    .map((part) => (part.toLowerCase() === "grok" ? "Grok" : part))
    .join(" ");
}

const runGrokCliCommand = Effect.fn("GrokProviderStatus.runGrokCliCommand")(function* (
  grokSettings: GrokSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = grokSettings.binaryPath || "grok";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });

  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

const probeGrokModels = Effect.fn("GrokProviderStatus.probeGrokModels")(function* (
  grokSettings: GrokSettings,
  environment: NodeJS.ProcessEnv,
) {
  const modelsResult = yield* runGrokCliCommand(grokSettings, ["models"], environment).pipe(
    Effect.timeoutOption(resolveProviderProbeTimeoutMs("grok", AUTH_PROBE_TIMEOUT_MS, environment)),
    Effect.result,
  );

  // Only a clean exit is parsed. Failed invocations print help or error text that
  // must not be read as model slugs or as a login verdict.
  const modelsOutput =
    Result.isSuccess(modelsResult) &&
    Option.isSome(modelsResult.success) &&
    modelsResult.success.value.code === 0
      ? modelsResult.success.value
      : undefined;

  const cliModels: GrokModelsCliOutput = modelsOutput
    ? parseGrokModelsCliOutput(`${modelsOutput.stdout}\n${modelsOutput.stderr}`)
    : { authenticated: null, models: [] };

  if (!modelsOutput) {
    yield* Effect.logWarning("Grok CLI model listing failed or timed out.", {
      errorTag: Result.isFailure(modelsResult)
        ? modelsResult.failure._tag
        : Option.isNone(modelsResult.success)
          ? "Timeout"
          : `ExitCode${modelsResult.success.value.code}`,
    });
  }

  return cliModels;
});

const decodeAvailableCommands = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

const decodeAvailableCommand = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    description: Schema.String,
    input: Schema.optional(Schema.NullOr(Schema.Struct({ hint: Schema.String }))),
  }),
);

interface SlashCommandDraft {
  name: string;
  description?: string;
  input?: { readonly hint: string };
}

export function grokSlashCommandsFromInitialize(
  initialized: EffectAcpSchema.InitializeResponse,
): ReadonlyArray<ServerProviderSlashCommand> {
  const commands = decodeAvailableCommands(initialized._meta?.availableCommands);

  const byName = new Map<string, ServerProviderSlashCommand>([
    [COMPACT_SLASH_COMMAND.name, COMPACT_SLASH_COMMAND],
  ]);

  for (const entry of Option.getOrElse(commands, () => [])) {
    const decoded = decodeAvailableCommand(entry);

    if (Option.isNone(decoded)) continue;
    const command = decoded.value;
    const name = command.name.trim();

    if (!name || name.toLowerCase() === "always-approve") continue;

    // Grok advertises /context, but its ACP handler completes without emitting output.
    if (name.toLowerCase() === "context") continue;
    const description = command.description.trim();
    const hint = command.input?.hint.trim();
    const slashCommand: SlashCommandDraft = { name };

    if (description) {
      slashCommand.description = description;
    }

    if (hint) {
      slashCommand.input = { hint };
    }

    byName.set(name, slashCommand);
  }

  return [...byName.values()];
}

/**
 * This never calls `authenticate` or `session/new`, so it cannot open a browser login or
 * boot the workspace's MCP servers.
 */
const discoverGrokMetadataViaAcpInitialize = Effect.fn(
  "GrokProviderStatus.discoverGrokMetadataViaAcpInitialize",
)(function* (grokSettings: GrokSettings, environment: NodeJS.ProcessEnv) {
  const acp = yield* createGrokAcpRuntime({
    grokSettings,
    environment,
    cwd: process.cwd(),
    clientInfo: { name: "t3-code-provider-probe", version: "0.0.0" },
  });

  const initialized = yield* acp.initialize();

  return {
    models: buildGrokModelsFromSessionModelState(sessionModelStateFromInitialize(initialized)),
    slashCommands: grokSlashCommandsFromInitialize(initialized),
  };
}, Effect.scoped);

export const checkGrokProviderStatus = Effect.fn("checkGrokProviderStatus")(function* (
  grokSettings: GrokSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = grokModelsFromSettings(grokSettings.customModels);

  if (!grokSettings.enabled) {
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Grok is disabled in Winograd settings.",
      },
    });
  }

  const probeEnvironment = grokProbeEnvironment(environment);
  const apiKey = environment[GROK_API_KEY_ENV]?.trim();

  const versionResult = yield* runGrokCliCommand(
    grokSettings,
    ["--version"],
    probeEnvironment,
  ).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("grok", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning("Grok CLI health check failed.", {
      errorTag: error._tag,
    });

    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: grokSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Grok CLI (`grok`) is not installed or not on PATH."
          : "Failed to execute Grok CLI health check.",
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: grokSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Grok CLI is installed but timed out while running `grok --version`.",
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);

  if (versionOutput.code !== 0) {
    yield* Effect.logWarning("Grok CLI version probe exited with a non-zero status.", {
      exitCode: versionOutput.code,
      stdoutLength: versionOutput.stdout.length,
      stderrLength: versionOutput.stderr.length,
    });

    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: grokSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "Grok CLI is installed but failed to run.",
      },
    });
  }

  // `grok models` reports login state and model slugs without starting the agent.
  let cliModels = yield* probeGrokModels(grokSettings, probeEnvironment);

  // An expired access token prints the logged-out line, then the CLI refreshes it in the same
  // process. Probing again after that process exited tells a refresh from a real logout.
  if (cliModels.authenticated === false && !apiKey) {
    const recheck = yield* probeGrokModels(grokSettings, probeEnvironment);

    if (recheck.authenticated !== null) {
      cliModels = recheck;
    }
  }

  const auth: ServerProviderAuth = apiKey
    ? { status: "authenticated", type: "api_key", label: "xAI API key" }
    : cliModels.authenticated === true
      ? { status: "authenticated", type: "cached_token", label: "Grok account" }
      : cliModels.authenticated === false
        ? { status: "unauthenticated" }
        : { status: "unknown" };

  const skills = yield* discoverGrokSkills(grokSettings, environment, cwd).pipe(
    Effect.tapError((cause) => Effect.logDebug("Grok skill discovery failed.", { cause })),
    Effect.orElseSucceed(() => []),
  );

  const acpExit = yield* discoverGrokMetadataViaAcpInitialize(grokSettings, probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("grok", GROK_ACP_INITIALIZE_TIMEOUT_MS, environment),
    ),
    Effect.exit,
  );

  const acpMetadata = Exit.isSuccess(acpExit) ? Option.getOrUndefined(acpExit.value) : undefined;
  const acpModels = acpMetadata?.models ?? [];
  const acpFailed = Exit.isFailure(acpExit) || Option.isNone(acpExit.value);

  if (acpFailed) {
    yield* Effect.logWarning("Grok ACP initialize probe failed or timed out.", {
      errorTag: Exit.isFailure(acpExit) ? causeErrorTag(acpExit.cause) : "Timeout",
    });
  }

  const discoveredModels = acpModels.length > 0 ? acpModels : cliModels.models;

  const models =
    discoveredModels.length > 0
      ? grokModelsFromSettings(grokSettings.customModels, discoveredModels)
      : fallbackModels;

  // The registry replaces cached models on a ready probe, so a fallback-only list must not be ready.
  const incompleteMessage = acpFailed
    ? "Grok CLI is installed but ACP initialize failed. Model options may be incomplete."
    : discoveredModels.length === 0
      ? "Grok CLI did not list any models. Model options may be incomplete."
      : undefined;

  if (auth.status === "unauthenticated") {
    return buildServerProvider({
      presentation: GROK_PRESENTATION,
      enabled: grokSettings.enabled,
      checkedAt,
      models,
      skills,
      probe: {
        installed: true,
        version,
        status: "error",
        auth,
        message: "Grok CLI is installed but not logged in. Run `grok login`.",
      },
    });
  }

  return buildServerProvider({
    presentation: GROK_PRESENTATION,
    enabled: grokSettings.enabled,
    checkedAt,
    models,
    skills,
    slashCommands: acpMetadata?.slashCommands ?? [COMPACT_SLASH_COMMAND],
    probe: incompleteMessage
      ? {
          installed: true,
          version,
          status: incompleteMessage ? "warning" : "ready",
          auth,
          message: incompleteMessage,
        }
      : { installed: true, version, status: incompleteMessage ? "warning" : "ready", auth },
  });
});

export const enrichGrokSnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> => {
  const { snapshot, publishSnapshot } = input;

  return enrichProviderSnapshotWithVersionAdvisory(snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Grok version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
