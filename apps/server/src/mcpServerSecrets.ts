/**
 * Sensitive MCP server variables live in the secret store, never in settings.json or on
 * the wire, as `{value: "", valueRedacted: true}`; sending that back keeps the secret.
 * Servers sit in the environment's `mcpServers` and each project's entry; helpers walk both.
 */
import type * as Types from "effect/Types";

import type {
  McpHttpTransport,
  McpServerConfig,
  McpServerOAuth,
  McpServerProjectOverride,
  McpServerVariable,
  ProjectSettingsOverrides,
  ServerSettings,
} from "@t3tools/contracts";

/** Where a server lives: the environment, or one project's overrides. */
type McpServerOwner = { readonly kind: "environment" } | { readonly kind: "project"; id: string };

type ServerEntry = McpServerConfig | McpServerProjectOverride;

const encode = (value: string) => Buffer.from(value, "utf8").toString("base64url");

/** Deterministic per (owner, server, variable kind, variable name). */
function mcpServerSecretName(input: {
  readonly owner: McpServerOwner;
  readonly server: string;
  readonly variableKind: VariableKind;
  readonly variable: string;
}): string {
  const owner = input.owner.kind === "environment" ? "env" : `project-${encode(input.owner.id)}`;

  return `mcp-${owner}-${encode(input.server)}-${input.variableKind}-${encode(input.variable)}`;
}

type VariableKind = "env" | "header" | "oauth";

interface VariableSite {
  readonly owner: McpServerOwner;
  readonly server: string;
  readonly variableKind: VariableKind;
  readonly variable: McpServerVariable;
}

type OAuthClientSecret = NonNullable<McpServerOAuth["clientSecret"]>;

/** As a variable, an OAuth client secret shares a header's handling. */
const oauthSecretVariable = (secret: OAuthClientSecret): McpServerVariable => {
  const variable: Types.Mutable<McpServerVariable> = {
    name: "clientSecret",
    value: secret.value,
    sensitive: secret.sensitive,
  };

  if (secret.valueRedacted !== undefined) variable.valueRedacted = secret.valueRedacted;

  if (secret.storedAs !== undefined) {
    variable.storedAs = { server: secret.storedAs.server, variable: "clientSecret" };
  }

  return variable;
};

const oauthSecretOf = (variable: McpServerVariable): OAuthClientSecret => {
  const secret: Types.Mutable<OAuthClientSecret> = {
    value: variable.value,
    sensitive: variable.sensitive,
  };

  if (variable.valueRedacted !== undefined) secret.valueRedacted = variable.valueRedacted;

  if (variable.storedAs !== undefined) secret.storedAs = { server: variable.storedAs.server };

  return secret;
};

function variablesOf(
  entry: ServerEntry,
): ReadonlyArray<{ readonly kind: VariableKind; readonly variable: McpServerVariable }> {
  const transport = entry.transport;

  if (transport === undefined) return [];

  if (transport.type === "stdio") {
    return transport.env.map((variable) => ({ kind: "env", variable }));
  }

  const secret = transport.oauth?.clientSecret;

  return [
    ...transport.headers.map((variable) => ({ kind: "header" as const, variable })),
    ...(secret === undefined
      ? []
      : [{ kind: "oauth" as const, variable: oauthSecretVariable(secret) }]),
  ];
}

function* variableSites(settings: ServerSettings): Generator<VariableSite> {
  for (const [server, entry] of Object.entries(settings.mcpServers)) {
    for (const { kind, variable } of variablesOf(entry)) {
      yield { owner: { kind: "environment" }, server, variableKind: kind, variable };
    }
  }

  for (const [id, overrides] of Object.entries(settings.projectSettingsOverrides)) {
    for (const [server, entry] of Object.entries(overrides.mcpServers ?? {})) {
      for (const { kind, variable } of variablesOf(entry)) {
        yield { owner: { kind: "project", id }, server, variableKind: kind, variable };
      }
    }
  }
}

const siteSecretName = (site: VariableSite) =>
  mcpServerSecretName({
    owner: site.owner,
    server: site.server,
    variableKind: site.variableKind,
    variable: site.variable.name,
  });

/**
 * Rebuild every server in `settings` with `map` applied to each variable.
 * Returns the input unchanged when no server has variables.
 */
function mapVariables(
  settings: ServerSettings,
  map: (site: VariableSite) => McpServerVariable,
): ServerSettings {
  const mapEntry = <Entry extends ServerEntry>(
    owner: McpServerOwner,
    server: string,
    entry: Entry,
  ): Entry => {
    const transport = entry.transport;

    if (transport === undefined) return entry;

    if (transport.type === "stdio") {
      if (transport.env.length === 0) return entry;

      return {
        ...entry,
        transport: {
          ...transport,
          env: transport.env.map((variable) =>
            map({ owner, server, variableKind: "env", variable }),
          ),
        },
      };
    }

    const secret = transport.oauth?.clientSecret;

    if (transport.headers.length === 0 && secret === undefined) return entry;

    const mappedTransport: Types.Mutable<McpHttpTransport> = {
      ...transport,
      headers: transport.headers.map((variable) =>
        map({ owner, server, variableKind: "header", variable }),
      ),
    };

    if (transport.oauth !== undefined && secret !== undefined) {
      mappedTransport.oauth = {
        ...transport.oauth,
        clientSecret: oauthSecretOf(
          map({
            owner,
            server,
            variableKind: "oauth",
            variable: oauthSecretVariable(secret),
          }),
        ),
      };
    }

    return { ...entry, transport: mappedTransport };
  };

  const mcpServers = Object.fromEntries(
    Object.entries(settings.mcpServers).map(([server, entry]): [string, McpServerConfig] => [
      server,
      mapEntry({ kind: "environment" }, server, entry),
    ]),
  );

  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(settings.projectSettingsOverrides).map(
      ([id, overrides]): [string, ProjectSettingsOverrides] => [
        id,
        overrides.mcpServers === undefined
          ? overrides
          : {
              ...overrides,
              mcpServers: Object.fromEntries(
                Object.entries(overrides.mcpServers).map(
                  ([server, entry]): [string, McpServerProjectOverride] => [
                    server,
                    mapEntry({ kind: "project", id }, server, entry),
                  ],
                ),
              ),
            },
      ],
    ),
  );

  return { ...settings, mcpServers, projectSettingsOverrides };
}

/** What a client sees: sensitive values blanked, with a flag that one is stored. */
export function redactMcpServerSecrets(settings: ServerSettings): ServerSettings {
  return mapVariables(settings, ({ variable }) => {
    if (!variable.sensitive) {
      const { valueRedacted: _omit, ...rest } = variable;

      return rest;
    }

    const redacted: Types.Mutable<McpServerVariable> = { ...variable, value: "" };

    if (variable.value.length > 0 || variable.valueRedacted) redacted.valueRedacted = true;

    return redacted;
  });
}

export type McpSecretChange =
  | { readonly kind: "write"; readonly secretName: string; readonly value: string }
  | { readonly kind: "copy"; readonly secretName: string; readonly from: string }
  | { readonly kind: "remove"; readonly secretName: string };

export interface McpServerSecretPlan {
  readonly settings: ServerSettings;
  readonly changes: ReadonlyArray<McpSecretChange>;
}

/**
 * The secret-store changes from `current` to `next`, and the redacted settings to persist.
 * A redacted variable keeps its secret (moved when `storedAs` names a rename, or taken from
 * a hand-edited inline value); a typed value replaces it; empty or non-sensitive removes it.
 */
export function planMcpServerSecrets(
  current: ServerSettings,
  next: ServerSettings,
): McpServerSecretPlan {
  const stored = new Map<string, McpServerVariable>();

  for (const site of variableSites(current)) {
    if (site.variable.sensitive) stored.set(siteSecretName(site), site.variable);
  }

  const changes: McpSecretChange[] = [];
  const kept = new Set<string>();

  const settings = mapVariables(next, (site) => {
    const secretName = siteSecretName(site);
    const { valueRedacted: _omit, storedAs, ...plain } = site.variable;

    if (!plain.sensitive) return plain;
    const redacted = { ...plain, value: "", valueRedacted: true };

    if (plain.value.length > 0) {
      kept.add(secretName);
      changes.push({ kind: "write", secretName, value: plain.value });

      return redacted;
    }

    if (!site.variable.valueRedacted) return plain;

    const from =
      storedAs === undefined
        ? secretName
        : siteSecretName({
            ...site,
            server: storedAs.server,
            variable: { ...plain, name: storedAs.variable },
          });

    const previous = stored.get(from);

    if (previous === undefined) return plain;
    kept.add(secretName);

    if (!previous.valueRedacted && previous.value.length > 0) {
      changes.push({ kind: "write", secretName, value: previous.value });
    } else if (from !== secretName) {
      changes.push({ kind: "copy", secretName, from });
    }

    return redacted;
  });

  for (const secretName of stored.keys()) {
    if (!kept.has(secretName)) changes.push({ kind: "remove", secretName });
  }

  return { settings, changes };
}

export interface MissingMcpServerSecrets {
  readonly settings: ServerSettings;
  readonly missing: ReadonlyArray<string>;
}

/**
 * Each redacted variable with no stored secret shown as empty, with its `server variable`. A server
 * renamed by hand in settings.json leaves its secrets under the old name.
 */
export function forgetMissingMcpServerSecrets(
  settings: ServerSettings,
  stored: ReadonlySet<string>,
): MissingMcpServerSecrets {
  const missing: string[] = [];

  const next = mapVariables(settings, (site) => {
    const { valueRedacted, ...rest } = site.variable;

    // A value typed into the file is kept as written.
    if (
      !rest.sensitive ||
      !valueRedacted ||
      rest.value.length > 0 ||
      stored.has(siteSecretName(site))
    ) {
      return site.variable;
    }

    missing.push(`${site.server} ${rest.name}`);

    return { ...rest, value: "" };
  });

  return { settings: missing.length === 0 ? settings : next, missing };
}

/** The secret names whose values `materializeMcpServerSecrets` needs. */
export function mcpServerSecretNames(settings: ServerSettings): ReadonlyArray<string> {
  const names: string[] = [];

  for (const site of variableSites(settings)) {
    if (
      site.variable.sensitive &&
      site.variable.valueRedacted &&
      site.variable.value.length === 0
    ) {
      names.push(siteSecretName(site));
    }
  }

  return names;
}

/** Settings with stored secret values filled back in, for server-side consumers. */
export function materializeMcpServerSecrets(
  settings: ServerSettings,
  secrets: ReadonlyMap<string, string>,
): ServerSettings {
  if (secrets.size === 0) return settings;

  return mapVariables(settings, (site) => {
    // A value typed into the file wins over a stored one.
    if (
      !site.variable.sensitive ||
      !site.variable.valueRedacted ||
      site.variable.value.length > 0
    ) {
      return site.variable;
    }

    return { ...site.variable, value: secrets.get(siteSecretName(site)) ?? "" };
  });
}
