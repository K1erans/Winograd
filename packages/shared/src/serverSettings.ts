import type { ModelPreferences } from "@t3tools/contracts/settings";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  globalIdleCompaction,
  type IdleCompactionMode,
  isProviderAvailable,
  isUnconfiguredDefaultInstanceEnabled,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  textGeneratorForSelection,
  isProviderTextGenerationCapable,
  type ModelSelection,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  ProjectSettingsOverrides,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ServerSettings,
  type ServerSettingsPatch,
  type SourceControlHostSettings,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { deepMerge } from "./Struct.ts";
import { fromLenientJson } from "./schemaJson.ts";
import { createModelSelection, readCustomModelEntries } from "./model.ts";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveBackgroundActivitySettings,
} from "./backgroundActivitySettings.ts";

// Only observability: a value the server migrates on load elsewhere in the file must not drop it.
const ServerObservabilitySettingsJson = fromLenientJson(
  Schema.Struct({ observability: ServerSettings.fields.observability }),
);

const decodeServerObservabilitySettingsJson = Schema.decodeUnknownOption(
  ServerObservabilitySettingsJson,
);

export function isModelSelectionProviderEnabled(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  const generator = textGeneratorForSelection(settings, selection.instanceId);

  if (generator !== undefined) return generator.enabled;

  const instanceConfig = Object.hasOwn(settings.providerInstances, selection.instanceId)
    ? settings.providerInstances[selection.instanceId]
    : undefined;

  if (instanceConfig !== undefined) {
    return resolveProviderInstanceEnabled(instanceConfig);
  }

  return isUnconfiguredDefaultInstanceEnabled(selection.instanceId);
}

const TEXT_GENERATION_FALLBACK_DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "muse",
  "pi",
  "opencode",
  "antigravity",
].map((driver) => ProviderDriverKind.make(driver));

/** Configured instances come after every default instance, so they only win when no default qualifies. */
export function fallbackTextGenerationModelSelection(
  providerInstances: ServerSettings["providerInstances"],
  isEnabled: (instanceId: ProviderInstanceId, driver: ProviderDriverKind, model: string) => boolean,
  options?: { readonly defaultModelSelection?: ModelSelection | null },
): ModelSelection | null {
  const threadDefault = options?.defaultModelSelection;

  // The thread default's custom model wins on its instance; the driver default still serves when that model is unusable.
  const selectionsFor = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => {
    const instance = providerInstances[instanceId];

    if (instance && instance.driver !== driver) return [];
    const config = instance?.config;
    const driverDefault = { instanceId, model: defaultTextGenerationModel(driver) };

    return threadDefault?.instanceId === instanceId &&
      readCustomModelEntries(
        Predicate.hasProperty(config, "customModels") ? config.customModels : undefined,
      ).some((entry) => entry.slug === threadDefault.model)
      ? [threadDefault, driverDefault]
      : [driverDefault];
  };

  const candidates = [
    ...TEXT_GENERATION_FALLBACK_DRIVERS.map(
      (driver) => [defaultInstanceIdForDriver(driver), driver] as const,
    ),
    ...Object.entries(providerInstances).flatMap(([instanceId, instance]) =>
      TEXT_GENERATION_FALLBACK_DRIVERS.includes(instance.driver)
        ? [[ProviderInstanceId.make(instanceId), instance.driver] as const]
        : [],
    ),
  ];

  for (const [instanceId, driver] of candidates) {
    for (const selection of selectionsFor(instanceId, driver)) {
      if (isEnabled(instanceId, driver, selection.model)) return selection;
    }
  }

  return null;
}

function defaultTextGenerationModel(driver: ProviderDriverKind): string {
  return (
    DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_MODEL_BY_PROVIDER[driver] ??
    DEFAULT_TEXT_GENERATION_MODEL
  );
}

/** A text generator, or a provider whose snapshot can generate text; no snapshots trusts settings. */
function isTextGenerationTargetUsable(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  instanceId: ProviderInstanceId,
): boolean {
  if (providers === undefined || textGeneratorForSelection(settings, instanceId) !== undefined) {
    return true;
  }

  const provider = providers.find((candidate) => candidate.instanceId === instanceId);

  return (
    provider?.enabled === true &&
    isProviderAvailable(provider) &&
    isProviderTextGenerationCapable(provider)
  );
}

export function resolveSourceControlWriterModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.sourceControlWriterModelSelection;

  return selection &&
    resolveTextGenerationSelectionEnabled(settings, projectId, selection.instanceId) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

export function resolveReviewGuideModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.reviewGuideModelSelection;

  // Text generators cannot investigate a checkout, so they never write review guides.
  return selection &&
    textGeneratorForSelection(settings, selection.instanceId) === undefined &&
    resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : resolveSourceControlWriterModelSelection(settings, providers, projectId);
}

/** Transcript cleanup follows the text generation model unless its own usable model is set. */
export function resolveSpeechPostProcessingModelSelection(
  settings: ServerSettings,
  providers?: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const selection = settings.speechPostProcessingModelSelection;

  return selection &&
    isModelSelectionProviderEnabled(settings, selection) &&
    isTextGenerationTargetUsable(settings, providers, selection.instanceId)
    ? selection
    : settings.textGenerationModelSelection;
}

export interface PersistedServerObservabilitySettings {
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
  readonly otlpLogsUrl: string | undefined;
}

function normalizePersistedServerSettingString(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();

  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function extractPersistedServerObservabilitySettings(input: {
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  };
}): PersistedServerObservabilitySettings {
  return {
    otlpTracesUrl: normalizePersistedServerSettingString(input.observability?.otlpTracesUrl),
    otlpMetricsUrl: normalizePersistedServerSettingString(input.observability?.otlpMetricsUrl),
    otlpLogsUrl: normalizePersistedServerSettingString(input.observability?.otlpLogsUrl),
  };
}

export function parsePersistedServerObservabilitySettings(
  raw: string,
): PersistedServerObservabilitySettings {
  const decoded = decodeServerObservabilitySettingsJson(raw);

  if (Option.isSome(decoded)) {
    return extractPersistedServerObservabilitySettings(decoded.value);
  }

  return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined, otlpLogsUrl: undefined };
}

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }

  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));

  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }

  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

function mergeSettingsEntries<Value>(
  current: Readonly<Record<string, Value>>,
  patch: Readonly<Record<string, Value | null>>,
): Record<string, Value> {
  const next = new Map(Object.entries(current));

  for (const [id, config] of Object.entries(patch)) {
    if (config === null) {
      next.delete(id);
    } else {
      next.set(id, config);
    }
  }

  return Object.fromEntries(next);
}

function mergeSkillToggles(
  current: Readonly<Record<string, Readonly<Record<string, boolean>>>>,
  patch: Readonly<Record<string, Readonly<Record<string, boolean | null>>>>,
): Record<string, Record<string, boolean>> {
  const next = new Map(Object.entries(current).map(([id, toggles]) => [id, { ...toggles }]));

  for (const [instanceId, choices] of Object.entries(patch)) {
    const toggles = { ...next.get(instanceId) };

    for (const [skill, enabled] of Object.entries(choices)) {
      if (enabled === null) delete toggles[skill];
      else toggles[skill] = enabled;
    }

    if (Object.keys(toggles).length === 0) next.delete(instanceId);
    else next.set(instanceId, toggles);
  }

  return Object.fromEntries(next);
}

// Secret persistence keys tokens by trimmed, lowercased host, so merge on the same key.
const byHost = (tokens: SourceControlHostSettings | undefined) =>
  Object.fromEntries(
    Object.entries(tokens ?? {}).map(([host, token]) => [host.trim().toLowerCase(), token]),
  );

const knownProjectOverrideKeys = new Set(Object.keys(ProjectSettingsOverrides.fields));

type ProjectSettingsOverridesPatchEntry = NonNullable<
  NonNullable<ServerSettingsPatch["projectSettingsOverrides"]>[ProjectId]
>;

function pickOverrideKeys(
  entry: Omit<ProjectSettingsOverridesPatchEntry, "skillToggles"> | undefined,
  known: boolean,
) {
  return Object.fromEntries(
    Object.entries<unknown>(entry ?? {}).filter(
      ([key]) => knownProjectOverrideKeys.has(key) === known,
    ),
  );
}

// Older clients omit providerInstances and skillToggles during whole-entry replacement; preserve them to avoid wiping overrides.
// skillToggles merges per skill instead, so concurrent writers keep each other's choices.
function mergeProjectSettingsOverridesPatch(
  current: Readonly<Record<string, ProjectSettingsOverrides>>,
  patch: Readonly<Record<string, ProjectSettingsOverridesPatchEntry | null>>,
): Record<string, ProjectSettingsOverrides> {
  const next = new Map(Object.entries(current));

  for (const [projectId, entry] of Object.entries(patch)) {
    if (entry === null) {
      next.delete(projectId);
      continue;
    }

    const { skillToggles: skillTogglesPatch, ...entryKeys } = entry;
    const storedProviderInstances = current[projectId]?.providerInstances;
    const storedSkillToggles = current[projectId]?.skillToggles;

    const merged: Types.Mutable<ProjectSettingsOverrides> = {
      // Preserve downgraded storage, but reject new unknown writes so clients can detect unsupported settings.
      ...pickOverrideKeys(current[projectId], false),
      ...pickOverrideKeys(entryKeys, true),
    };

    if (!Object.hasOwn(entry, "providerInstances") && storedProviderInstances !== undefined) {
      merged.providerInstances = storedProviderInstances;
    }

    const skillToggles =
      skillTogglesPatch === undefined
        ? storedSkillToggles
        : mergeSkillToggles(storedSkillToggles ?? {}, skillTogglesPatch);

    next.set(
      projectId,
      skillToggles !== undefined && Object.keys(skillToggles).length > 0
        ? { ...merged, skillToggles }
        : merged,
    );
  }

  return Object.fromEntries(next);
}

export function deriveLegacyProjectOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): Pick<
  ServerSettings,
  "projectAgentBrowserAccessOverrides" | "projectAutoPullOverrides" | "projectScriptOverrides"
> {
  const projectAgentBrowserAccessOverrides: Record<string, boolean> = {};
  const projectAutoPullOverrides: Record<string, boolean> = {};
  const projectScriptOverrides: Record<string, ServerSettings["defaultProjectScripts"] | null> = {};

  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry.enableAgentBrowserAccess !== undefined) {
      projectAgentBrowserAccessOverrides[projectId] = entry.enableAgentBrowserAccess;
    }

    if (entry.defaultAutoPull !== undefined) {
      projectAutoPullOverrides[projectId] = entry.defaultAutoPull;
    }

    if (entry.defaultProjectScripts !== undefined) {
      projectScriptOverrides[projectId] = entry.defaultProjectScripts;
    }
  }

  return { projectAgentBrowserAccessOverrides, projectAutoPullOverrides, projectScriptOverrides };
}

function translateLegacyProjectOverridePatch(
  current: Pick<ServerSettings, "projectSettingsOverrides">,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const {
    projectAgentBrowserAccessOverrides,
    projectAutoPullOverrides,
    projectScriptOverrides,
    ...rest
  } = patch;

  if (
    projectAgentBrowserAccessOverrides === undefined &&
    projectAutoPullOverrides === undefined &&
    projectScriptOverrides === undefined
  ) {
    return patch;
  }

  const currentEntries: Readonly<Record<string, ProjectSettingsOverrides>> =
    current.projectSettingsOverrides;

  const entries = new Map<string, ProjectSettingsOverridesPatchEntry | null>(
    Object.entries(rest.projectSettingsOverrides ?? {}),
  );

  // Canonical entries outrank legacy maps, including deliberately omitted keys.
  const canonicalProjectIds = new Set(Object.keys(rest.projectSettingsOverrides ?? {}));

  const applyKey = <K extends ProjectScopedServerSettingKey>(
    map: Readonly<Record<string, ProjectSettingsOverrides[K] | null>> | undefined,
    key: K,
  ) => {
    if (map === undefined) return;

    for (const [projectId, value] of Object.entries(map)) {
      if (canonicalProjectIds.has(projectId)) continue;

      const entry: Types.Mutable<ProjectSettingsOverridesPatchEntry> = {
        ...(entries.get(projectId) ?? currentEntries[projectId]),
      };

      if (value === null || value === undefined) {
        delete entry[key];
      } else {
        entry[key] = value;
      }

      entries.set(projectId, Object.keys(entry).length === 0 ? null : entry);
    }
  };

  applyKey(projectAgentBrowserAccessOverrides, "enableAgentBrowserAccess");
  applyKey(projectAutoPullOverrides, "defaultAutoPull");
  applyKey(projectScriptOverrides, "defaultProjectScripts");

  return {
    ...rest,
    projectSettingsOverrides: Object.fromEntries(entries),
  };
}

/**
 * A client from before `idleCompaction` patches the old boolean switch. Turning
 * it off keeps "Never" rather than reverting to the default.
 */
function patchedIdleCompaction(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): IdleCompactionMode {
  if (patch.idleCompaction !== undefined) return patch.idleCompaction;
  const legacy = patch.compactIdleThreads;

  if (legacy === undefined) return globalIdleCompaction(current);

  if (Predicate.isString(legacy)) return legacy;

  if (legacy) return "beforeCacheExpires";

  return globalIdleCompaction(current) === "off" ? "off" : "onReturn";
}

type IntervalOverrides = Types.Mutable<
  Pick<ServerSettingsPatch, "automaticGitFetchInterval" | "providerHealthRefreshInterval">
>;

export function applyServerSettingsPatch(
  current: ServerSettings,
  rawPatch: ServerSettingsPatch,
): ServerSettings {
  const patch = translateLegacyProjectOverridePatch(current, rawPatch);
  const selectionPatch = patch.textGenerationModelSelection;

  const {
    migrateModelPreferences,
    setModelFavorites,
    setModelsHidden,
    setProviderModelOrder,
    providerModelPreferences,
    automaticGitFetchInterval,
    providerHealthRefreshInterval,
    backgroundActivityProfile,
    backgroundActivity,
    worktreeCleanup: worktreeCleanupPatch,
    // Merged per entry below; its `null` removals must not reach deepMerge.
    usageLimitSources: usageLimitSourcesPatch,
    textGenerators: textGeneratorsPatch,
    secretProviders: secretProvidersPatch,
    skillToggles: skillTogglesPatch,
    sourceControlHosts: sourceControlHostsPatch,
    usagePriceOverrides: usagePriceOverridesPatch,
    usageModelAliases: usageModelAliasesPatch,
    mcpServers: mcpServersPatch,
    // Entry replacement: deepMerge would keep keys the client meant to clear.
    projectSettingsOverrides: projectSettingsOverridesPatch,
    projectAgentBrowserAccessOverrides: _legacyBrowserAccess,
    projectAutoPullOverrides: _legacyAutoPull,
    projectScriptOverrides: _legacyScripts,
    ...patchForMerge
  } = patch;

  const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(current);

  const hasIntervalOverride =
    automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined;

  const intervalOverrides: IntervalOverrides = {};

  if (automaticGitFetchInterval !== undefined) {
    intervalOverrides.automaticGitFetchInterval = automaticGitFetchInterval;
  }

  if (providerHealthRefreshInterval !== undefined) {
    intervalOverrides.providerHealthRefreshInterval = providerHealthRefreshInterval;
  }

  const backgroundActivityPatch =
    backgroundActivityProfile !== undefined
      ? hasIntervalOverride
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: backgroundActivityProfile,
            overrides: intervalOverrides,
          }
        : {
            schemaVersion: 1 as const,
            profile: backgroundActivityProfile,
            overrides: intervalOverrides,
          }
      : hasIntervalOverride
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
            overrides:
              currentBackgroundActivity.profile === "custom"
                ? { ...currentBackgroundActivity.overrides, ...intervalOverrides }
                : { ...intervalOverrides },
          }
        : undefined;

  const initialFavorites =
    patch.favorites ?? current.favorites ?? migrateModelPreferences?.favorites ?? null;

  const favorites =
    setModelFavorites?.reduce(
      (current, change) => {
        const exists = current.some(
          (favorite) => favorite.provider === change.provider && favorite.model === change.model,
        );

        if (change.favorite) {
          if (!exists) current.push({ provider: change.provider, model: change.model });

          return current;
        }

        return current.filter(
          (favorite) => favorite.provider !== change.provider || favorite.model !== change.model,
        );
      },
      [...(initialFavorites ?? [])],
    ) ?? initialFavorites;

  const initialModelPreferences =
    providerModelPreferences ??
    current.providerModelPreferences ??
    migrateModelPreferences?.providerModelPreferences ??
    null;

  let nextModelPreferences = initialModelPreferences;

  if (setModelsHidden?.length) {
    const updated = { ...initialModelPreferences };

    for (const change of setModelsHidden) {
      const preferences = (Object.hasOwn(updated, change.provider)
        ? updated[change.provider]
        : undefined) ?? {
        hiddenModels: [],
        modelOrder: [],
      };

      const hiddenModels = preferences.hiddenModels.filter((model) => model !== change.model);

      if (change.hidden) hiddenModels.push(change.model);
      updated[change.provider] = { ...preferences, hiddenModels };
    }

    nextModelPreferences = updated;
  }

  if (setProviderModelOrder) {
    const preferences = nextModelPreferences?.[setProviderModelOrder.provider] ?? {
      hiddenModels: [],
      modelOrder: [],
    };

    nextModelPreferences = {
      ...nextModelPreferences,
      [setProviderModelOrder.provider]: {
        ...preferences,
        modelOrder: [...setProviderModelOrder.modelOrder],
      },
    };
  }

  const next = deepMerge(current, patchForMerge);

  const nextWithReplacementsBase: Types.Mutable<typeof next> = {
    ...next,
    favorites,
    providerModelPreferences: nextModelPreferences,
  };

  if (worktreeCleanupPatch !== undefined) {
    nextWithReplacementsBase.worktreeCleanup =
      worktreeCleanupPatch?.mode === "custom"
        ? {
            mode: "custom" as const,
            rules:
              current.worktreeCleanup?.mode === "custom"
                ? {
                    ...current.worktreeCleanup.rules,
                    ...worktreeCleanupPatch.rules,
                  }
                : {
                    worktreeKeepWhen: next.storageCleanup.worktreeKeepWhen,
                    worktreeAfterDays: next.storageCleanup.worktreeAfterDays,
                    worktreeSettledAfterDays: next.storageCleanup.worktreeSettledAfterDays,
                    worktreeOnMerge: next.storageCleanup.worktreeOnMerge,
                    worktreeOnDelete: next.storageCleanup.worktreeOnDelete,
                    worktreeUnchanged: next.storageCleanup.worktreeUnchanged,
                    ...worktreeCleanupPatch.rules,
                  },
          }
        : worktreeCleanupPatch;
  }

  nextWithReplacementsBase.backgroundActivity =
    backgroundActivity !== undefined
      ? backgroundActivity.overrides !== undefined
        ? {
            ...deepMerge(currentBackgroundActivity, backgroundActivity),
            overrides: backgroundActivity.overrides,
          }
        : { ...deepMerge(currentBackgroundActivity, backgroundActivity) }
      : currentBackgroundActivity;

  if (backgroundActivity === undefined && backgroundActivityPatch !== undefined) {
    nextWithReplacementsBase.backgroundActivity = backgroundActivityPatch;
  }

  if (patch.providerInstances !== undefined) {
    nextWithReplacementsBase.providerInstances = patch.providerInstances;
  }

  if (
    patch.worktreesDirectory !== undefined &&
    patch.worktreesDirectory !== current.worktreesDirectory
  ) {
    nextWithReplacementsBase.previousWorktreesDirectories = [
      ...current.previousWorktreesDirectories.filter(
        (directory) => directory !== patch.worktreesDirectory,
      ),
      ...(current.worktreesDirectory !== "" &&
      !current.previousWorktreesDirectories.includes(current.worktreesDirectory)
        ? [current.worktreesDirectory]
        : []),
    ];
  }

  // Per host, a patched field replaces the saved one: deepMerge would keep a cleared account pin.
  if (sourceControlHostsPatch !== undefined) {
    nextWithReplacementsBase.sourceControlHosts = {
      ...current.sourceControlHosts,
      ...Object.fromEntries(
        Object.entries(sourceControlHostsPatch).map(([kind, fields]) => {
          const saved = current.sourceControlHosts[kind];
          const merged = { ...saved, ...fields };

          // Older clients send the whole token map; a host missing from it keeps its saved
          // token. An empty map still clears them all.
          return [
            kind,
            Predicate.isObject(fields.tokens) && Object.keys(fields.tokens).length > 0
              ? {
                  ...merged,
                  tokens: {
                    ...byHost(Predicate.isObject(saved?.tokens) ? saved.tokens : undefined),
                    ...byHost(fields.tokens),
                  },
                }
              : merged,
          ];
        }),
      ),
    };
  }

  if (projectSettingsOverridesPatch !== undefined) {
    nextWithReplacementsBase.projectSettingsOverrides = Object.fromEntries(
      Object.entries(
        mergeProjectSettingsOverridesPatch(
          current.projectSettingsOverrides,
          projectSettingsOverridesPatch,
        ),
      ).filter(([, entry]) => Object.keys(entry).length > 0),
    );
  }

  if (patch.defaultModelSelection !== undefined) {
    nextWithReplacementsBase.defaultModelSelection = patch.defaultModelSelection;
  }

  if (patch.fallbackModelSelection !== undefined) {
    nextWithReplacementsBase.fallbackModelSelection = patch.fallbackModelSelection;
  }

  if (patch.speechPostProcessingModelSelection !== undefined) {
    nextWithReplacementsBase.speechPostProcessingModelSelection =
      patch.speechPostProcessingModelSelection;
  }

  if (patch.defaultProjectScripts !== undefined) {
    nextWithReplacementsBase.defaultProjectScripts = patch.defaultProjectScripts;
  }

  if (usageLimitSourcesPatch !== undefined) {
    nextWithReplacementsBase.usageLimitSources = mergeSettingsEntries(
      current.usageLimitSources,
      usageLimitSourcesPatch,
    );
  }

  if (skillTogglesPatch !== undefined) {
    nextWithReplacementsBase.skillToggles = mergeSkillToggles(
      current.skillToggles,
      skillTogglesPatch,
    );
  }

  if (textGeneratorsPatch !== undefined) {
    nextWithReplacementsBase.textGenerators = mergeSettingsEntries(
      current.textGenerators,
      textGeneratorsPatch,
    );
  }

  if (secretProvidersPatch !== undefined) {
    nextWithReplacementsBase.secretProviders = mergeSettingsEntries(
      current.secretProviders,
      secretProvidersPatch,
    );
  }

  if (usagePriceOverridesPatch !== undefined) {
    nextWithReplacementsBase.usagePriceOverrides = mergeSettingsEntries(
      current.usagePriceOverrides,
      usagePriceOverridesPatch,
    );
  }

  if (usageModelAliasesPatch !== undefined) {
    nextWithReplacementsBase.usageModelAliases = mergeSettingsEntries(
      current.usageModelAliases,
      usageModelAliasesPatch,
    );
  }

  // Each server is replaced whole: deepMerge would mix a stdio and an http
  // transport, or keep a variable the client removed.
  if (mcpServersPatch !== undefined) {
    nextWithReplacementsBase.mcpServers = mergeSettingsEntries(current.mcpServers, mcpServersPatch);
  }

  if (patch.disabledSkills !== undefined) {
    nextWithReplacementsBase.disabledSkills = patch.disabledSkills;
  }

  if (patch.sourceControlWriterModelSelection !== undefined) {
    nextWithReplacementsBase.sourceControlWriterModelSelection =
      patch.sourceControlWriterModelSelection;
  }

  if (patch.reviewGuideModelSelection !== undefined) {
    nextWithReplacementsBase.reviewGuideModelSelection = patch.reviewGuideModelSelection;
  }

  if (automaticGitFetchInterval !== undefined) {
    nextWithReplacementsBase.automaticGitFetchInterval = automaticGitFetchInterval;
  }

  if (providerHealthRefreshInterval !== undefined) {
    nextWithReplacementsBase.providerHealthRefreshInterval = providerHealthRefreshInterval;
  }

  const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
    nextWithReplacementsBase.backgroundActivity,
  );

  const resolvedBackgroundActivity = resolveBackgroundActivitySettings(
    normalizedBackgroundActivity,
  );

  const nextWithReplacements = {
    ...withIdleCompaction(nextWithReplacementsBase, patchedIdleCompaction(current, patch)),
    ...deriveLegacyProjectOverrides(nextWithReplacementsBase),
    backgroundActivity: normalizedBackgroundActivity,
    automaticGitFetchInterval: resolvedBackgroundActivity.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolvedBackgroundActivity.providerHealthRefreshInterval,
    backgroundActivityProfile: resolvedBackgroundActivity.profile,
  };

  if (!selectionPatch) {
    return nextWithReplacements;
  }

  const instanceId = selectionPatch.instanceId ?? current.textGenerationModelSelection.instanceId;
  const model = selectionPatch.model ?? current.textGenerationModelSelection.model;

  const options = shouldReplaceTextGenerationModelSelection(selectionPatch)
    ? selectionPatch.options
    : mergeModelSelectionOptionsById({
        current: current.textGenerationModelSelection.options,
        patch: selectionPatch.options,
      });

  return {
    ...nextWithReplacements,
    textGenerationModelSelection: createModelSelection(instanceId, model, options),
  };
}

export function resolveModelPreferences(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences> = {},
): ModelPreferences {
  return {
    favorites: settings.favorites ?? legacy.favorites ?? [],
    providerModelPreferences:
      settings.providerModelPreferences ?? legacy.providerModelPreferences ?? {},
  };
}

type ModelPreferencesMigration = Types.Mutable<
  NonNullable<ServerSettingsPatch["migrateModelPreferences"]>
>;

function migrationEntries(
  favorites: ModelPreferences["favorites"] | undefined,
  providerModelPreferences: ModelPreferences["providerModelPreferences"] | undefined,
): ModelPreferencesMigration {
  const migration: ModelPreferencesMigration = {};

  if (favorites !== undefined) migration.favorites = favorites;

  if (providerModelPreferences !== undefined) {
    migration.providerModelPreferences = providerModelPreferences;
  }

  return migration;
}

/** Empty legacy values do not claim ownership before another client can migrate its saved list. */
export function modelPreferencesMigrationPatch(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences>,
): ServerSettingsPatch | null {
  const favorites =
    settings.favorites === null && (legacy.favorites?.length ?? 0) > 0
      ? legacy.favorites
      : undefined;

  const providerModelPreferences =
    settings.providerModelPreferences === null &&
    Object.keys(legacy.providerModelPreferences ?? {}).length > 0
      ? legacy.providerModelPreferences
      : undefined;

  return favorites === undefined && providerModelPreferences === undefined
    ? null
    : { migrateModelPreferences: migrationEntries(favorites, providerModelPreferences) };
}
