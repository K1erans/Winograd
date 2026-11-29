// @effect-diagnostics nodeBuiltinImport:off - Build bootstrap reads optional root env files before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

export interface T3CodePublicConfig {
  readonly clerkPublishableKey: string | undefined;
  readonly clerkJwtTemplate: string | undefined;
  readonly clerkCliOAuthClientId: string | undefined;
  readonly relayUrl: string | undefined;
  readonly mobileOtlpTracesUrl: string | undefined;
  readonly mobileOtlpTracesDataset: string | undefined;
  readonly mobileOtlpTracesToken: string | undefined;
  readonly relayClientOtlpTracesUrl: string | undefined;
  readonly relayClientOtlpTracesDataset: string | undefined;
  readonly relayClientOtlpTracesToken: string | undefined;
}

type Environment = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

export function loadRepoEnv({
  baseEnv = process.env,
  repoRoot = REPO_ROOT,
}: {
  readonly baseEnv?: Environment;
  readonly repoRoot?: string;
} = {}) {
  const rootEnv = readEnvFile(NodePath.join(repoRoot, ".env"));
  const localEnv = readEnvFile(NodePath.join(repoRoot, ".env.local"));
  const config = resolvePublicConfig(baseEnv, localEnv, rootEnv);

  const env = {
    ...rootEnv,
    ...localEnv,
    ...baseEnv,
  };

  if (config.clerkPublishableKey) {
    env.T3CODE_CLERK_PUBLISHABLE_KEY = config.clerkPublishableKey;
    env.VITE_CLERK_PUBLISHABLE_KEY = config.clerkPublishableKey;
    env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY = config.clerkPublishableKey;
  }

  if (config.clerkJwtTemplate) {
    env.T3CODE_CLERK_JWT_TEMPLATE = config.clerkJwtTemplate;
    env.VITE_CLERK_JWT_TEMPLATE = config.clerkJwtTemplate;
    env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE = config.clerkJwtTemplate;
  }

  if (config.clerkCliOAuthClientId) {
    env.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID = config.clerkCliOAuthClientId;
    env.VITE_CLERK_CLI_OAUTH_CLIENT_ID = config.clerkCliOAuthClientId;
  }

  if (config.relayUrl) {
    env.T3CODE_RELAY_URL = config.relayUrl;
    env.VITE_T3CODE_RELAY_URL = config.relayUrl;
  }

  if (config.mobileOtlpTracesUrl) {
    env.T3CODE_MOBILE_OTLP_TRACES_URL = config.mobileOtlpTracesUrl;
    env.EXPO_PUBLIC_OTLP_TRACES_URL = config.mobileOtlpTracesUrl;
  }

  if (config.mobileOtlpTracesDataset) {
    env.T3CODE_MOBILE_OTLP_TRACES_DATASET = config.mobileOtlpTracesDataset;
    env.EXPO_PUBLIC_OTLP_TRACES_DATASET = config.mobileOtlpTracesDataset;
  }

  if (config.mobileOtlpTracesToken) {
    env.T3CODE_MOBILE_OTLP_TRACES_TOKEN = config.mobileOtlpTracesToken;
    env.EXPO_PUBLIC_OTLP_TRACES_TOKEN = config.mobileOtlpTracesToken;
  }

  if (config.relayClientOtlpTracesUrl) {
    env.T3CODE_RELAY_CLIENT_OTLP_TRACES_URL = config.relayClientOtlpTracesUrl;
    env.VITE_RELAY_OTLP_TRACES_URL = config.relayClientOtlpTracesUrl;
  }

  if (config.relayClientOtlpTracesDataset) {
    env.T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET = config.relayClientOtlpTracesDataset;
    env.VITE_RELAY_OTLP_TRACES_DATASET = config.relayClientOtlpTracesDataset;
  }

  if (config.relayClientOtlpTracesToken) {
    env.T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN = config.relayClientOtlpTracesToken;
    env.VITE_RELAY_OTLP_TRACES_TOKEN = config.relayClientOtlpTracesToken;
  }

  return env;
}

function resolvePublicConfig(...sources: readonly Environment[]): T3CodePublicConfig {
  return {
    clerkPublishableKey: firstNonEmpty(
      sources,
      "T3CODE_CLERK_PUBLISHABLE_KEY",
      "VITE_CLERK_PUBLISHABLE_KEY",
      "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
    ),
    clerkJwtTemplate: firstNonEmpty(
      sources,
      "T3CODE_CLERK_JWT_TEMPLATE",
      "VITE_CLERK_JWT_TEMPLATE",
      "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
    ),
    clerkCliOAuthClientId: firstNonEmpty(
      sources,
      "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
      "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
    ),
    relayUrl: firstNonEmpty(sources, "T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL"),
    mobileOtlpTracesUrl: firstNonEmpty(
      sources,
      "T3CODE_MOBILE_OTLP_TRACES_URL",
      "EXPO_PUBLIC_OTLP_TRACES_URL",
    ),
    mobileOtlpTracesDataset: firstNonEmpty(
      sources,
      "T3CODE_MOBILE_OTLP_TRACES_DATASET",
      "EXPO_PUBLIC_OTLP_TRACES_DATASET",
    ),
    mobileOtlpTracesToken: firstNonEmpty(
      sources,
      "T3CODE_MOBILE_OTLP_TRACES_TOKEN",
      "EXPO_PUBLIC_OTLP_TRACES_TOKEN",
    ),
    relayClientOtlpTracesUrl: firstNonEmpty(
      sources,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL",
      "VITE_RELAY_OTLP_TRACES_URL",
    ),
    relayClientOtlpTracesDataset: firstNonEmpty(
      sources,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET",
      "VITE_RELAY_OTLP_TRACES_DATASET",
    ),
    relayClientOtlpTracesToken: firstNonEmpty(
      sources,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN",
      "VITE_RELAY_OTLP_TRACES_TOKEN",
    ),
  };
}

function firstNonEmpty(sources: readonly Environment[], ...names: readonly string[]) {
  for (const source of sources) {
    for (const name of names) {
      const value = source[name]?.trim();

      if (value) {
        return value;
      }
    }
  }

  return undefined;
}

function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
