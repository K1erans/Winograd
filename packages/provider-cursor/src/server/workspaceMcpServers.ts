// The SDK leaves editor variables literal; agent-level stdio clients take precedence.
import type { McpServerConfig } from "@cursor/sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { Predicate } from "effect";

// The SDK's own placeholder grammar: `${env:NAME}`, `${NAME}` and `${NAME:-default}`.
const PLACEHOLDER_PATTERN = /\$\{(?:env:([A-Za-z_][A-Za-z0-9_]*)|([^:}]+)(?::-([^}]*))?)\}/g;

const WORKSPACE_VARIABLE_PATTERN =
  /\$\{(?:workspaceFolder|workspaceFolderBasename|userHome|pathSeparator|\/)\}/;

const WORKSPACE_PATH_PATTERN = /^\$\{(?:workspaceFolder|userHome)\}[\\/]/;

// These exit when their script argument is missing; other arguments may be labels a server ignores.
const SCRIPT_INTERPRETERS = new Set(["node", "bun", "tsx", "python", "python3"]);

const StringRecord = Schema.Record(Schema.String, Schema.String);

const CursorMcpFile = Schema.Struct({
  mcpServers: Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.Struct({
        type: Schema.optional(Schema.Literal("stdio")),
        command: Schema.String,
        args: Schema.optional(Schema.Array(Schema.String)),
        env: Schema.optional(StringRecord),
        cwd: Schema.optional(Schema.String),
        startupTimeoutSec: Schema.optional(Schema.Number),
      }),
      Schema.Struct({
        type: Schema.optional(Schema.Literals(["http", "sse"])),
        url: Schema.String,
      }),
    ]),
  ),
});

const decodeCursorMcpFile = Schema.decodeUnknownOption(CursorMcpFile);
const decodeJsonValue = Schema.decodeUnknownOption(Schema.Json);

const decodeDisabledServers = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

type JsonObject = { readonly [key: string]: Schema.Json };

interface CursorStdioMcpServerConfig {
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  startupTimeoutSec?: number;
}

function isJsonObject(value: Schema.Json | undefined): value is JsonObject {
  return Predicate.isObject(value);
}

function expandJsonValue(
  value: Schema.Json | undefined,
  resolve: (text: string) => string,
): Schema.Json | undefined {
  if (value === undefined) return undefined;

  if (Predicate.isString(value)) return resolve(value);

  if (Array.isArray(value)) {
    return value.map((item) => expandJsonValue(item, resolve) ?? null);
  }

  if (isJsonObject(value)) {
    const expanded: Record<string, Schema.Json> = {};

    for (const [key, item] of Object.entries(value)) {
      const next = expandJsonValue(item, resolve);

      if (next !== undefined) expanded[key] = next;
    }

    return expanded;
  }

  return value;
}

// Only servers whose literal copy cannot start: the SDK also starts the file-defined copy and
// loses its handle when it keeps the inline one, and inline configs drop envFile and enabledTools.
function needsWorkspaceExpansion(server: Schema.Json | undefined): boolean {
  if (!isJsonObject(server)) return false;

  if ("envFile" in server || "enabledTools" in server) return false;
  const { command, cwd, args } = server;

  return (
    [command, cwd].some(
      (text) => Predicate.isString(text) && WORKSPACE_VARIABLE_PATTERN.test(text),
    ) ||
    (Predicate.isString(command) &&
      SCRIPT_INTERPRETERS.has(command.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "")) &&
      Array.isArray(args) &&
      Predicate.isString(args[0]) &&
      WORKSPACE_PATH_PATTERN.test(args[0]))
  );
}

/** Cursor's project slug, as `~/.cursor/projects/<slug>` names it. */
function cursorProjectSlug(projectRoot: string): string {
  return projectRoot
    .replace(/[^a-zA-Z0-9]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export const cursorWorkspaceMcpServers = Effect.fn("cursorWorkspaceMcpServers")(function* (
  cwd: string,
  environment: NodeJS.ProcessEnv,
  // The project file is the checkout's own; a restricted turn must not start its commands.
  options: { readonly includeProject: boolean },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const readJsonc = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.map((contents): Schema.Json | undefined => {
        const errors: ParseError[] = [];
        const value: unknown = parseJsonc(contents, errors, { allowTrailingComma: true });

        if (errors.length !== 0) return null;

        return Option.getOrElse(decodeJsonValue(value), () => null);
      }),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    );

  const hostEnvironment = yield* HostProcess.Environment;

  const root = yield* spawnAndCollect(
    "git",
    ChildProcess.make("git", ["rev-parse", "--show-toplevel"], { cwd }),
  ).pipe(Effect.option);

  const projectRoot =
    Option.isSome(root) && root.value.code === 0 ? root.value.stdout.replace(/\n$/, "") : cwd;

  const userHome = yield* HostProcess.HomeDirectory;
  const cursorDataDirectory = hostEnvironment.CURSOR_DATA_DIR || path.join(userHome, ".cursor");

  const loadDisabled = fileSystem
    .readFileString(
      path.join(
        cursorDataDirectory,
        "projects",
        cursorProjectSlug(projectRoot),
        "mcp-disabled.json",
      ),
    )
    .pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("[]")),
      Effect.flatMap(decodeDisabledServers),
      Effect.map((names) => new Set(names)),
    );

  let disabled: Set<string> | undefined;

  const variables = new Map([
    ["workspaceFolder", projectRoot],
    ["workspaceFolderBasename", path.basename(projectRoot)],
    ["userHome", userHome],
    ["pathSeparator", path.sep],
    ["/", path.sep],
  ]);

  const resolve = (text: string) =>
    text.replace(
      PLACEHOLDER_PATTERN,
      (match, envName: string | undefined, name: string, fallback: string | undefined) =>
        (envName === undefined
          ? (variables.get(name) ?? environment[name] ?? fallback)
          : (environment[envName] ?? "")) ?? match,
    );

  const seen = new Set<string>();
  const servers: Record<string, McpServerConfig> = {};

  for (const file of [
    ...(options.includeProject ? [path.join(projectRoot, ".cursor", "mcp.json")] : []),
    path.join(userHome, ".cursor", "mcp.json"),
  ]) {
    const contents = yield* readJsonc(file);
    // Like the SDK, expand before validating, so `"type": "${env:TYPE}"` is valid.
    const config = decodeCursorMcpFile(expandJsonValue(contents, resolve));

    if (Option.isNone(config)) continue;

    const rawServers =
      isJsonObject(contents) && isJsonObject(contents.mcpServers) ? contents.mcpServers : undefined;

    if (rawServers === undefined) continue;

    for (const [name, server] of Object.entries(config.value.mcpServers)) {
      if (seen.has(name)) continue;
      seen.add(name);

      // Plugin definitions take precedence in the SDK, which can see enabled plugins.
      if (
        "command" in server &&
        !name.startsWith("plugin-") &&
        needsWorkspaceExpansion(rawServers[name])
      ) {
        disabled ??= yield* loadDisabled;

        if (disabled.has(name)) continue;

        const stdioConfig: CursorStdioMcpServerConfig = {
          command: server.command,
          cwd: server.cwd ?? projectRoot,
        };

        if (server.type !== undefined) stdioConfig.type = server.type;

        if (server.args !== undefined) stdioConfig.args = [...server.args];

        if (server.env !== undefined) stdioConfig.env = { ...server.env };

        if (server.startupTimeoutSec !== undefined) {
          stdioConfig.startupTimeoutSec = server.startupTimeoutSec;
        }

        servers[name] = stdioConfig;
      }
    }
  }

  return servers;
});
