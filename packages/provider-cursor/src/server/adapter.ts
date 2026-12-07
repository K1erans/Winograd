import type {
  AgentMessage,
  AgentOptions,
  InteractionUpdate,
  McpServerConfig,
  RunResult,
  SDKModel,
  SDKUserMessage,
  SettingSource,
  ToolCall,
} from "@cursor/sdk";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { formatReadToolLabel, formatSearchToolLabel } from "@t3tools/shared/toolActivity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isOrchestrationV2WorkActive,
  defaultInstanceIdForDriver,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  mcpServerVariableRecord,
  type ProviderInstanceId,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ThreadId,
} from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { CursorTransportFailure } from "./transportFailure.ts";
import { cursorContextWindowTokens, cursorSdkModelSelection } from "./sdkModel.ts";
import {
  appendCursorInvokedSkills,
  cursorSlashSkillNames,
  discoverCursorSkills,
  hasCursorSkillMention,
  rewriteCursorSkillMentions,
} from "./skills.ts";
import { cursorWorkspaceMcpServers } from "./workspaceMcpServers.ts";
import { t3OrchestrationPrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import { isCursorSdkError } from "./sdk.ts";
import { Predicate, Match } from "effect";

export { cursorSdkModelSelection } from "./sdkModel.ts";

const CURSOR_DRIVER_KIND = CursorAgentSdk.CURSOR_PROVIDER;
export const CURSOR_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(CURSOR_DRIVER_KIND);

export const CursorProviderCapabilitiesV2 = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    // A steer can move a foreground subagent to the background. Mailbox wakes
    // stay queued so a notification does not cut into the live turn.
    activeSteeringInterruptsTools: true,
    activeSteeringAcceptsAttachments: false,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: true,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
    supportsBackgroundWait: true,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: true,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: true,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: true,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "weak",
    nativeRequestIds: "none",
  },
  runtimePolicy: {
    enforcement: "native",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface CursorRuntimeAgentPolicy {
  readonly autoReview: boolean;
  readonly sandboxEnabled: boolean;
}

export function cursorRuntimeAgentPolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  platform: NodeJS.Platform,
): CursorRuntimeAgentPolicy {
  const sandboxPolicyType =
    Predicate.isObjectOrArray(runtimePolicy.sandboxPolicy) &&
    "type" in runtimePolicy.sandboxPolicy &&
    Predicate.isString(runtimePolicy.sandboxPolicy.type)
      ? runtimePolicy.sandboxPolicy.type
      : undefined;

  const autoReview =
    runtimePolicy.approvalPolicy === undefined
      ? runtimePolicy.runtimeMode === "approval-required" || runtimePolicy.runtimeMode === "auto"
      : runtimePolicy.approvalPolicy !== "never";

  return {
    autoReview,
    // The Windows SDK has no filesystem sandbox; omit the default only when
    // Auto-review still gates execution. Explicit policies remain authoritative.
    sandboxEnabled:
      runtimePolicy.sandboxPolicy === undefined
        ? runtimePolicy.runtimeMode !== "full-access" && !(platform === "win32" && autoReview)
        : sandboxPolicyType !== "dangerFullAccess",
  };
}

const T3_MCP_SERVER = "t3-code";

export function cursorMcpServers(
  session: McpProviderSession.McpProviderSessionConfig | undefined,
): Record<string, McpServerConfig> | undefined {
  if (session === undefined) {
    return undefined;
  }

  const servers = session.tools?.servers ?? [];

  return {
    ...Object.fromEntries(
      servers.map((server): [string, McpServerConfig] => [
        server.name,
        server.transport.type === "stdio"
          ? {
              type: "stdio",
              command: server.transport.command,
              args: [...server.transport.args],
              env: mcpServerVariableRecord(server.transport.env),
            }
          : {
              type: "http",
              url: server.transport.url,
              headers: mcpServerVariableRecord(server.transport.headers),
            },
      ]),
    ),
    [T3_MCP_SERVER]: {
      type: "http",
      url: session.endpoint,
      headers: {
        Authorization: session.authorizationHeader,
      },
    },
  };
}

function providerSession(input: {
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | null;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CursorAgentSdk.CURSOR_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: input.cwd ?? process.cwd(),
    model: input.model,
    capabilities: CursorProviderCapabilitiesV2,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly storeCwd: string;
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CursorAgentSdk.CURSOR_PROVIDER,
      nativeThreadId: input.nativeThreadId,
    }),
    driver: CursorAgentSdk.CURSOR_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: CursorAgentSdk.CURSOR_PROVIDER,
      nativeId: input.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    nativeMetadata: { cursorStoreCwd: input.storeCwd },
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function nativeThreadId(providerThread: OrchestrationV2ProviderThread): string {
  const id = providerThread.nativeThreadRef?.nativeId;

  if (id === null || id === undefined) {
    throw new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CursorAgentSdk.CURSOR_PROVIDER,
      detail: `Provider thread ${providerThread.id} is missing its Grok Build agent id.`,
    });
  }

  return id;
}

/** The SDK loads no CLI settings unless `settingSources` is supplied. */
const CURSOR_AGENT_SETTING_SOURCES = [
  "project",
  "user",
  "team",
  "mdm",
  "plugins",
] as const satisfies ReadonlyArray<SettingSource>;

/** Whether the checkout's own Cursor config (settings, hooks, MCP servers) may load: only unrestricted turns. */
function cursorLoadsProjectConfig(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  platform: NodeJS.Platform,
): boolean {
  const policy = cursorRuntimeAgentPolicy(runtimePolicy, platform);

  return (
    runtimePolicy.runtimeMode === "full-access" && !policy.autoReview && !policy.sandboxEnabled
  );
}

type MutableLocalAgentOptions = {
  -readonly [K in keyof NonNullable<AgentOptions["local"]>]: NonNullable<AgentOptions["local"]>[K];
};

type MutableAgentOptions = {
  -readonly [K in keyof AgentOptions]: AgentOptions[K];
};

export function makeCursorAgentOptions(input: {
  readonly apiKey?: string;
  readonly modelSelection: ModelSelection;
  readonly models?: ReadonlyArray<ServerProviderModel>;
  readonly sdkModels?: ReadonlyArray<SDKModel>;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly threadId: ThreadId;
  readonly platform: NodeJS.Platform;
}): AgentOptions {
  const policy = cursorRuntimeAgentPolicy(input.runtimePolicy, input.platform);

  const local: MutableLocalAgentOptions = {
    autoReview: policy.autoReview,
    settingSources: cursorLoadsProjectConfig(input.runtimePolicy, input.platform)
      ? [...CURSOR_AGENT_SETTING_SOURCES]
      : CURSOR_AGENT_SETTING_SOURCES.filter((source) => source !== "project"),
    sandboxOptions: {
      enabled: policy.sandboxEnabled,
    },
    enableAgentRetries: true,
  };

  if (input.runtimePolicy.cwd !== null) local.cwd = input.runtimePolicy.cwd;

  if (input.runtimePolicy.workspace !== undefined) {
    local.dirs = [...input.runtimePolicy.workspace.extraRoots];
  }

  const options: MutableAgentOptions = {
    model: cursorSdkModelSelection(input.modelSelection, input.models, input.sdkModels),
    name: `Winograd ${input.threadId}`,
    mode: input.runtimePolicy.interactionMode === "plan" ? "plan" : "agent",
    local,
  };

  if (input.apiKey !== undefined) options.apiKey = input.apiKey;

  return options;
}

class CursorModelUnavailableError extends Schema.TaggedError<CursorModelUnavailableError>()(
  "CursorModelUnavailableError",
  {
    model: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Grok Build cannot run the model "${this.model}". Choose a model available in your Grok Build account, or use OpenCode for OpenRouter and other API-key models.`;
  }
}

function cursorBlockedMcpServersNotice(servers: ReadonlyArray<string>): string {
  const others = servers.filter((server) => server !== T3_MCP_SERVER);

  return [
    ...(servers.includes(T3_MCP_SERVER)
      ? [
          "Your Grok Build team's MCP policy blocks Winograd's MCP server, so Grok Build runs in this thread without Winograd tools such as delegation, thread tools, and device control. A Grok Build team admin can allow the t3-code server.",
        ]
      : []),
    ...(others.length === 0
      ? []
      : [
          `Your Grok Build team's MCP policy blocks ${others.join(", ")}, so Grok Build runs without ${others.length === 1 ? "that server" : "those servers"}.`,
        ]),
  ].join("\n\n");
}

// Uncoded SDK model rejections are identifiable only by message prefix.
const classifyCursorModelRejection =
  (modelSelection: ModelSelection) => (error: CursorAgentSdk.CursorAgentSdkRunnerError) =>
    isCursorSdkError(error.cause, "ConfigurationError") &&
    error.cause.message.startsWith("Cannot use this model:")
      ? new CursorModelUnavailableError({ model: modelSelection.model, cause: error.cause })
      : error;

type JsonObject = { readonly [key: string]: Schema.Json };

const decodeJsonValue = Schema.decodeUnknownOption(Schema.Json);

const decodeShellOutputEvent = Schema.decodeUnknownOption(
  Schema.Struct({
    case: Schema.Literals(["stdout", "stderr"]),
    value: Schema.Struct({ data: Schema.String }),
  }),
);

type CursorMcpOutputContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string | undefined; readonly data: string };

interface CursorNormalizedMcpOutput {
  readonly isError: boolean;
  readonly content: ReadonlyArray<CursorMcpOutputContentPart>;
}

type CursorToolOutputValue =
  | CursorNormalizedMcpOutput
  | Extract<NonNullable<ToolCall["result"]>, { readonly status: "success" }>["value"]
  | Extract<NonNullable<ToolCall["result"]>, { readonly status: "error" }>["error"]
  | undefined;

function stableJson(value: CursorToolOutputValue): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function isJsonObject(value: Schema.Json | undefined): value is JsonObject {
  return Predicate.isObject(value);
}

function toJsonObject(value: Schema.Json | undefined): JsonObject | undefined {
  return isJsonObject(value) ? value : undefined;
}

function nestedString(
  value: Schema.Json | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  let current: Schema.Json | undefined = value;

  for (const key of keys) {
    current = toJsonObject(current)?.[key];
  }

  return Predicate.isString(current) ? current : undefined;
}

function cursorToolFailed(toolCall: ToolCall): boolean {
  if (toolCall.result?.status === "error") {
    return true;
  }

  // The SDK reports a shell command that exits non-zero as a success.
  if (toolCall.type === "shell" && toolCall.result?.status === "success") {
    return toolCall.result.value.exitCode !== 0;
  }

  return toolCall.type === "mcp" && toolCall.result?.status === "success"
    ? toolCall.result.value.isError
    : false;
}

function cursorToolOutput(toolCall: ToolCall): CursorToolOutputValue {
  const result = toolCall.result;

  if (result === undefined) {
    return undefined;
  }

  if (toolCall.type === "mcp" && toolCall.result?.status === "success") {
    return {
      ...toolCall.result.value,
      content: toolCall.result.value.content.flatMap((part): Array<CursorMcpOutputContentPart> => [
        ...(part.text === undefined ? [] : [{ type: "text" as const, text: part.text.text }]),
        ...(part.image === undefined
          ? []
          : [
              {
                type: "image" as const,
                mimeType: part.image.mimeType,
                data: part.image.data,
              },
            ]),
      ]),
    };
  }

  return result.status === "success" ? result.value : result.error;
}

function cursorToolOutputText(toolCall: ToolCall): string {
  if (toolCall.type === "shell" && toolCall.result?.status === "success") {
    return [toolCall.result.value.stdout, toolCall.result.value.stderr]
      .filter((part) => part.length > 0)
      .join("\n");
  }

  if (toolCall.type === "mcp" && toolCall.result?.status === "success") {
    return toolCall.result.value.content
      .flatMap((part) => (part.text === undefined ? [] : [part.text.text]))
      .join("\n");
  }

  const output = cursorToolOutput(toolCall);

  if (output === undefined) {
    return "";
  }

  return Predicate.isString(output) ? output : stableJson(output);
}

function cursorToolName(toolCall: ToolCall): string {
  if (toolCall.type !== "mcp") {
    return toolCall.type;
  }

  const provider = toolCall.args.providerIdentifier ?? "mcp";
  const tool = toolCall.args.toolName ?? "unknown";

  return `mcp__${provider}__${tool}`;
}

function cursorToolFileName(toolCall: ToolCall): string {
  switch (toolCall.type) {
    case "write":
    case "delete":
    case "read":
    case "edit":
    case "ls":
      return toolCall.args.path;
    case "generateImage":
      return toolCall.args.filePath ?? "generated-image";
    default:
      return cursorToolName(toolCall);
  }
}

function cursorToolSearchPattern(toolCall: ToolCall): string | undefined {
  switch (toolCall.type) {
    case "glob":
      return toolCall.args.globPattern;
    case "grep":
      return toolCall.args.pattern;
    case "semSearch":
      return toolCall.args.query;
    case "ls":
      return toolCall.args.path;
    case "readLints":
      return toolCall.args.paths.join(", ");
    default:
      return undefined;
  }
}

type CursorLsDirectoryNode = Extract<
  Extract<ToolCall, { readonly type: "ls" }>["result"],
  { readonly status: "success" }
>["value"]["directoryTreeRoot"];

function cursorLsSearchResults(
  node: CursorLsDirectoryNode,
  path: Path.Path,
): ReadonlyArray<{ readonly fileName: string }> {
  return [
    ...node.childrenFiles.map((file) => ({ fileName: path.join(node.absPath, file.name) })),
    ...node.childrenDirs.flatMap((child) => cursorLsSearchResults(child, path)),
  ];
}

interface MutableCursorSearchResult {
  fileName: string;
  line?: number;
  column?: number;
  preview?: string;
}

function cursorToolSearchResults(
  toolCall: ToolCall,
  path: Path.Path,
): ReadonlyArray<{
  readonly fileName: string;
  readonly line?: number;
  readonly column?: number;
  readonly preview?: string;
}> {
  if (toolCall.result?.status !== "success") {
    return [];
  }

  switch (toolCall.type) {
    case "glob":
      return toolCall.result.value.files.map((fileName) => ({ fileName }));
    case "grep":
      return Object.values(toolCall.result.value.workspaceResults ?? {}).flatMap((result) => {
        if (result.type === "files") {
          return result.output.files.map((fileName) => ({ fileName }));
        }

        if (result.type === "count") {
          return result.output.counts.map((entry) => ({
            fileName: entry.file,
            preview: `${entry.count} ${entry.count === 1 ? "match" : "matches"}`,
          }));
        }

        return result.output.matches.map((entry) =>
          entry.lineNumber === undefined
            ? { fileName: entry.file, preview: entry.line }
            : { fileName: entry.file, line: entry.lineNumber, preview: entry.line },
        );
      });
    case "ls":
      return cursorLsSearchResults(toolCall.result.value.directoryTreeRoot, path);
    case "readLints":
      return toolCall.result.value.fileDiagnostics.flatMap((file) =>
        file.diagnostics.map((diagnostic) => {
          const line = diagnostic.range?.start?.line;
          const character = diagnostic.range?.start?.character;
          const hasLine = Predicate.isNumber(line) && Number.isInteger(line) && line >= 0;

          const entry: MutableCursorSearchResult = {
            fileName: file.path,
            preview: diagnostic.message,
          };

          if (hasLine) {
            entry.line = line + 1;

            if (Predicate.isNumber(character) && Number.isInteger(character) && character >= 0) {
              entry.column = character + 1;
            }
          }

          return entry;
        }),
      );
    case "semSearch":
      return [
        {
          fileName: "semantic-search",
          preview: toolCall.result.value.results,
        },
      ];
    default:
      return [];
  }
}

function cursorTodoSteps(
  toolCall: Extract<ToolCall, { readonly type: "updateTodos" }>,
): ReadonlyArray<OrchestrationV2PlanStep> {
  const todos =
    toolCall.result?.status === "success" ? toolCall.result.value.todos : toolCall.args.todos;

  return todos
    .filter((todo) => todo.status !== "cancelled" && todo.content.trim().length > 0)
    .map((todo, index) => ({
      id: `todo-${index + 1}`,
      text: todo.content,
      status: Match.value(todo.status).pipe(
        Match.when("inProgress", () => "running" as const),
        Match.when("completed", () => "completed" as const),
        Match.orElse(() => "pending" as const),
      ),
    }));
}

type CursorGrepToolCall = Extract<ToolCall, { readonly type: "grep" }>;

type CursorGrepWorkspaceResults = NonNullable<
  Extract<
    NonNullable<CursorGrepToolCall["result"]>,
    { readonly status: "success" }
  >["value"]["workspaceResults"]
>;

type CursorReadToolCall = Extract<ToolCall, { readonly type: "read" }>;

type CursorGlobToolCall = Extract<ToolCall, { readonly type: "glob" }>;

type CursorShellToolCall = Extract<ToolCall, { readonly type: "shell" }>;

type CursorLsToolCall = Extract<ToolCall, { readonly type: "ls" }>;

type CursorReadLintsToolCall = Extract<ToolCall, { readonly type: "readLints" }>;

type CursorReadLintsDiagnostic = Extract<
  NonNullable<CursorReadLintsToolCall["result"]>,
  { readonly status: "success" }
>["value"]["fileDiagnostics"][number]["diagnostics"][number];

type CursorMcpToolCall = Extract<ToolCall, { readonly type: "mcp" }>;

type CursorMcpContentItem = Extract<
  NonNullable<CursorMcpToolCall["result"]>,
  { readonly status: "success" }
>["value"]["content"][number];

type NestedToolResult<Value> =
  | { readonly status: "success"; readonly value: Value }
  | { readonly status: "error"; readonly error: Schema.Json };

function assistantTextsFromConversationSteps(steps: ReadonlyArray<unknown>): ReadonlyArray<string> {
  return steps.flatMap((step) => {
    const record = toJsonObject(Option.getOrUndefined(decodeJsonValue(step)));

    if (record?.type === "assistantMessage") {
      const text = nestedString(record, ["message", "text"]);

      return text === undefined || text.length === 0 ? [] : [text];
    }

    const text = nestedString(record, ["assistantMessage", "text"]);

    return text === undefined || text.length === 0 ? [] : [text];
  });
}

function nestedToolResult<Value>(
  rawResult: Schema.Json | undefined,
  mapSuccess: (success: JsonObject) => Value,
): NestedToolResult<Value> | undefined {
  const result = toJsonObject(rawResult);

  if (result === undefined) {
    return undefined;
  }

  const success = toJsonObject(result.success);

  if (success !== undefined) {
    return {
      status: "success",
      value: mapSuccess(success),
    };
  }

  return {
    status: "error",
    error: result.error ?? result.permissionDenied ?? result,
  };
}

function nestedGrepWorkspaceResults(success: JsonObject): CursorGrepWorkspaceResults {
  const workspaces = toJsonObject(success.workspaceResults);

  if (workspaces === undefined) {
    return {};
  }

  const mapped: CursorGrepWorkspaceResults = {};

  for (const [workspace, rawWorkspaceResult] of Object.entries(workspaces)) {
    const workspaceResult = toJsonObject(rawWorkspaceResult);
    const content = toJsonObject(workspaceResult?.content);
    const rawMatches = Array.isArray(content?.matches) ? content.matches : [];

    const matches = rawMatches.flatMap((rawFileMatch) => {
      const fileMatch = toJsonObject(rawFileMatch);
      const file = Predicate.isString(fileMatch?.file) ? fileMatch.file : "";
      const lineMatches = Array.isArray(fileMatch?.matches) ? fileMatch.matches : [];

      return lineMatches.flatMap((rawLineMatch) => {
        const lineMatch = toJsonObject(rawLineMatch);

        if (lineMatch === undefined) {
          return [];
        }

        const line = Predicate.isString(lineMatch.content) ? lineMatch.content : undefined;

        if (file.length === 0 || line === undefined) {
          return [];
        }

        return [
          Predicate.isNumber(lineMatch.lineNumber)
            ? { file, line, lineNumber: lineMatch.lineNumber }
            : { file, line },
        ];
      });
    });

    mapped[workspace] = {
      type: "content",
      output: {
        matches,
        totalMatches: Predicate.isNumber(content?.totalMatchedLines)
          ? content.totalMatchedLines
          : matches.length,
      },
    };
  }

  return mapped;
}

function nestedArray(value: Schema.Json | undefined): ReadonlyArray<Schema.Json> {
  return Array.isArray(value) ? value : [];
}

function nestedLsDirectory(rawNode: Schema.Json | undefined): CursorLsDirectoryNode {
  const node = toJsonObject(rawNode);

  return {
    absPath: Predicate.isString(node?.absPath) ? node.absPath : "",
    childrenDirs: nestedArray(node?.childrenDirs).map(nestedLsDirectory),
    childrenFiles: nestedArray(node?.childrenFiles).flatMap((rawFile) => {
      const name = toJsonObject(rawFile)?.name;

      return Predicate.isString(name) ? [{ name }] : [];
    }),
    childrenWereProcessed: node?.childrenWereProcessed === true,
    fullSubtreeExtensionCounts: Object.fromEntries(
      Object.entries(toJsonObject(node?.fullSubtreeExtensionCounts) ?? {}).filter(
        (entry): entry is [string, number] => Predicate.isNumber(entry[1]),
      ),
    ),
    numFiles: Predicate.isNumber(node?.numFiles) ? node.numFiles : 0,
  };
}

function parseDiagnosticSeverity(
  value: Schema.Json | undefined,
): CursorReadLintsDiagnostic["severity"] {
  if (value === "error" || value === "warning" || value === "information" || value === "hint") {
    return value;
  }

  return "error";
}

interface MutableDiagnosticPosition {
  line?: number;
  character?: number;
}

function parseDiagnosticPosition(
  raw: Schema.Json | undefined,
): MutableDiagnosticPosition | undefined {
  const record = toJsonObject(raw);

  if (record === undefined) return undefined;
  const position: MutableDiagnosticPosition = {};

  if (Predicate.isNumber(record.line)) position.line = record.line;

  if (Predicate.isNumber(record.character)) position.character = record.character;

  return position;
}

function parseDiagnosticRange(
  raw: Schema.Json | undefined,
): CursorReadLintsDiagnostic["range"] | undefined {
  const record = toJsonObject(raw);

  if (record === undefined) return undefined;
  const start = parseDiagnosticPosition(record.start);
  const end = parseDiagnosticPosition(record.end);
  const range: NonNullable<CursorReadLintsDiagnostic["range"]> = {};

  if (start !== undefined) range.start = start;

  if (end !== undefined) range.end = end;

  return range;
}

function parseMcpContentItem(rawPart: Schema.Json): CursorMcpContentItem | undefined {
  const part = toJsonObject(rawPart);

  if (part === undefined) return undefined;
  const item: CursorMcpContentItem = {};
  const textRecord = toJsonObject(part.text);

  if (textRecord !== undefined && Predicate.isString(textRecord.text)) {
    item.text = { text: textRecord.text };
  }

  const imageRecord = toJsonObject(part.image);

  if (imageRecord !== undefined && Predicate.isString(imageRecord.data)) {
    item.image = Predicate.isString(imageRecord.mimeType)
      ? { data: imageRecord.data, mimeType: imageRecord.mimeType }
      : { data: imageRecord.data };
  }

  return item;
}

function nestedToolCallFromEnvelope(
  envelope: JsonObject,
): { readonly callId: string; readonly toolCall: ToolCall } | undefined {
  const callId = Predicate.isString(envelope.toolCallId) ? envelope.toolCallId : undefined;
  const wrapperEntry = Object.entries(envelope).find(([key]) => key.endsWith("ToolCall"));

  if (wrapperEntry === undefined) {
    return undefined;
  }

  const [wrapperName, rawCall] = wrapperEntry;
  const call = toJsonObject(rawCall);

  if (call === undefined) {
    return undefined;
  }

  const args = toJsonObject(call.args) ?? {};
  const fallbackCallId = `nested-${wrapperName}`;
  const nestedCallId = callId ?? fallbackCallId;

  switch (wrapperName) {
    case "readToolCall": {
      const success = toJsonObject(toJsonObject(call.result)?.success);

      const path = Predicate.isString(args.path)
        ? args.path
        : Predicate.isString(success?.path)
          ? success.path
          : "<unknown path>";

      const result = nestedToolResult(call.result, (value) => ({
        content: Predicate.isString(value.content) ? value.content : "",
        totalLines: Predicate.isNumber(value.totalLines) ? value.totalLines : 0,
        fileSize: Predicate.isNumber(value.fileSize) ? value.fileSize : 0,
      }));

      const toolCall: CursorReadToolCall =
        result === undefined
          ? { type: "read", args: { path } }
          : { type: "read", args: { path }, result };

      return { callId: nestedCallId, toolCall };
    }

    case "globToolCall": {
      const globArgs: CursorGlobToolCall["args"] = {
        globPattern: Predicate.isString(args.globPattern) ? args.globPattern : "**/*",
      };

      if (Predicate.isString(args.targetDirectory)) {
        globArgs.targetDirectory = args.targetDirectory;
      }

      const result = nestedToolResult(call.result, (value) => ({
        files: Array.isArray(value.files)
          ? value.files.filter((file): file is string => Predicate.isString(file))
          : [],
        totalFiles: Predicate.isNumber(value.totalFiles) ? value.totalFiles : 0,
        clientTruncated: false,
        ripgrepTruncated: false,
      }));

      const toolCall: CursorGlobToolCall =
        result === undefined
          ? { type: "glob", args: globArgs }
          : { type: "glob", args: globArgs, result };

      return { callId: nestedCallId, toolCall };
    }

    case "grepToolCall": {
      const grepArgs: CursorGrepToolCall["args"] = {
        pattern: Predicate.isString(args.pattern) ? args.pattern : "",
      };

      if (Predicate.isString(args.path)) grepArgs.path = args.path;

      if (Predicate.isString(args.glob)) grepArgs.glob = args.glob;

      if (Predicate.isString(args.outputMode)) grepArgs.outputMode = args.outputMode;

      if (Predicate.isBoolean(args.caseInsensitive)) {
        grepArgs.caseInsensitive = args.caseInsensitive;
      }

      if (Predicate.isNumber(args.offset)) grepArgs.offset = args.offset;

      if (Predicate.isBoolean(args.multiline)) grepArgs.multiline = args.multiline;

      const result = nestedToolResult(call.result, (value) => ({
        workspaceResults: nestedGrepWorkspaceResults(value),
      }));

      const toolCall: CursorGrepToolCall =
        result === undefined
          ? { type: "grep", args: grepArgs }
          : { type: "grep", args: grepArgs, result };

      return { callId: nestedCallId, toolCall };
    }

    case "shellToolCall": {
      const rawResult = toJsonObject(call.result);
      const permissionDenied = toJsonObject(rawResult?.permissionDenied);

      const command = Predicate.isString(args.command)
        ? args.command
        : Predicate.isString(permissionDenied?.command)
          ? permissionDenied.command
          : "<unknown command>";

      const result = nestedToolResult(call.result, (value) => ({
        stdout: Predicate.isString(value.stdout) ? value.stdout : "",
        stderr: Predicate.isString(value.stderr) ? value.stderr : "",
        exitCode: Predicate.isNumber(value.exitCode) ? value.exitCode : 0,
        signal: Predicate.isString(value.signal) ? value.signal : "",
        executionTime: Predicate.isNumber(value.executionTime) ? value.executionTime : 0,
      }));

      const toolCall: CursorShellToolCall =
        result === undefined
          ? { type: "shell", args: { command } }
          : { type: "shell", args: { command }, result };

      return { callId: nestedCallId, toolCall };
    }

    case "lsToolCall": {
      const result = nestedToolResult(call.result, (value) => ({
        directoryTreeRoot: nestedLsDirectory(value.directoryTreeRoot),
      }));

      const toolCall: CursorLsToolCall =
        result === undefined
          ? { type: "ls", args: { path: Predicate.isString(args.path) ? args.path : "" } }
          : {
              type: "ls",
              args: { path: Predicate.isString(args.path) ? args.path : "" },
              result,
            };

      return { callId: nestedCallId, toolCall };
    }

    case "readLintsToolCall": {
      const result = nestedToolResult(call.result, (value) => ({
        fileDiagnostics: nestedArray(value.fileDiagnostics).map((rawFile) => {
          const file = toJsonObject(rawFile);

          const diagnostics = nestedArray(file?.diagnostics).flatMap(
            (rawDiagnostic): Array<CursorReadLintsDiagnostic> => {
              const diagnostic = toJsonObject(rawDiagnostic);

              if (diagnostic === undefined) return [];
              const range = parseDiagnosticRange(diagnostic.range);

              const item: CursorReadLintsDiagnostic = {
                severity: parseDiagnosticSeverity(diagnostic.severity),
                message: Predicate.isString(diagnostic.message) ? diagnostic.message : "",
                source: Predicate.isString(diagnostic.source) ? diagnostic.source : "",
                code: Predicate.isString(diagnostic.code) ? diagnostic.code : "",
              };

              if (range !== undefined) item.range = range;

              return [item];
            },
          );

          return {
            path: Predicate.isString(file?.path) ? file.path : "",
            diagnostics,
            diagnosticsCount: diagnostics.length,
          };
        }),
        totalFiles: Predicate.isNumber(value.totalFiles) ? value.totalFiles : 0,
        totalDiagnostics: Predicate.isNumber(value.totalDiagnostics) ? value.totalDiagnostics : 0,
      }));

      const paths = nestedArray(args.paths).filter((path): path is string =>
        Predicate.isString(path),
      );

      const toolCall: CursorReadLintsToolCall =
        result === undefined
          ? { type: "readLints", args: { paths } }
          : { type: "readLints", args: { paths }, result };

      return { callId: nestedCallId, toolCall };
    }

    case "mcpToolCall": {
      const mcpArgs: CursorMcpToolCall["args"] = {};

      if (Predicate.isString(args.providerIdentifier)) {
        mcpArgs.providerIdentifier = args.providerIdentifier;
      }

      if (Predicate.isString(args.toolName)) mcpArgs.toolName = args.toolName;

      const nestedArgs = toJsonObject(args.args);

      if (nestedArgs !== undefined) mcpArgs.args = { ...nestedArgs };

      const result = nestedToolResult(call.result, (value) => ({
        content: nestedArray(value.content).flatMap((rawPart) => {
          const parsed = parseMcpContentItem(rawPart);

          return parsed === undefined ? [] : [parsed];
        }),
        isError: value.isError === true,
      }));

      const toolCall: CursorMcpToolCall =
        result === undefined
          ? { type: "mcp", args: mcpArgs }
          : { type: "mcp", args: mcpArgs, result };

      return { callId: nestedCallId, toolCall };
    }

    default: {
      const type = wrapperName.slice(0, -"ToolCall".length);
      const result = nestedToolResult(call.result, (value) => value);

      const fallback: JsonObject = result === undefined ? { type, args } : { type, args, result };

      // SAFETY: Unrecognized nested tool wrappers fall through to dynamic_tool rendering.
      return { callId: nestedCallId, toolCall: fallback as ToolCall };
    }
  }
}

function toolCallsFromConversationSteps(
  steps: ReadonlyArray<unknown>,
): ReadonlyArray<{ readonly callId: string; readonly toolCall: ToolCall }> {
  return steps.flatMap((step) => {
    const record = toJsonObject(Option.getOrUndefined(decodeJsonValue(step)));

    if (record?.type === "toolCall") {
      const message = toJsonObject(record.message);

      if (!Predicate.isString(message?.type)) {
        return [];
      }

      // SAFETY: Conversation toolCall step carries a Cursor ToolCall discriminated by type.
      return [
        {
          callId: Predicate.isString(record.callId) ? record.callId : `nested-${message.type}`,
          toolCall: message as ToolCall,
        },
      ];
    }

    const envelope = toJsonObject(record?.toolCall);
    const nested = envelope === undefined ? undefined : nestedToolCallFromEnvelope(envelope);

    return nested === undefined ? [] : [nested];
  });
}

function textFromAgentMessage(message: AgentMessage): string {
  const value = message.message;

  if (Predicate.isString(value)) {
    return value;
  }

  const jsonValue = Option.getOrUndefined(decodeJsonValue(value));

  const direct =
    nestedString(jsonValue, ["text"]) ??
    nestedString(jsonValue, ["message", "text"]) ??
    nestedString(jsonValue, ["userMessage", "text"]) ??
    nestedString(jsonValue, ["assistantMessage", "text"]);

  if (direct !== undefined) {
    return direct;
  }

  const content = toJsonObject(jsonValue)?.content;

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .flatMap((part) => {
      const text = toJsonObject(part)?.text;

      return Predicate.isString(text) ? [text] : [];
    })
    .join("");
}

interface CursorProjectionTarget {
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
  readonly rootNodeId: OrchestrationV2ExecutionNode["rootNodeId"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly providerThreadId: OrchestrationV2ProviderThread["id"] | null;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"] | null;
}

// Cursor results can omit output; retain more streamed fallback than the persisted tail.
const MAX_CURSOR_STREAMED_OUTPUT_CHARS = 256 * 1024;

function streamedOutputTail(output: string): string {
  const start = Math.max(0, output.length - MAX_CURSOR_STREAMED_OUTPUT_CHARS);

  return output.slice(splitsSurrogatePair(output, start) ? start + 1 : start);
}

// After a turn ends, a retryable stream error can make Cursor's SDK resume from
// an older checkpoint inside the same run. When those resumes save nothing, it
// ends with either retry limit even though the answer was already delivered.
const CURSOR_POST_TURN_RETRY_ERRORS = new Set([
  "Agent turn stopped after repeated resume attempts made no progress",
  "Connection failed repeatedly",
]);

interface ActiveCursorToolCall {
  readonly callId: string;
  toolCall: ToolCall;
  readonly target: CursorProjectionTarget;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  streamedOutput: string;
}

interface ActiveCursorSubagent {
  task: OrchestrationV2Subagent;
  toolCall: Extract<ToolCall, { readonly type: "task" }>;
  readonly callId: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  nextChildOrdinal: number;
  resultProjected: boolean;
  // Nested tools and text Cursor streamed live; the completion transcript fills in only the rest.
  readonly liveToolCallIds: Set<string>;
  streamedAssistantText: string;
  readonly tools: Map<string, ActiveCursorToolCall>;
  readonly assistant: ActiveCursorTextStream;
  readonly reasoning: ActiveCursorTextStream;
}

interface ActiveCursorTextSegment {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
  readonly ordinal: number;
  text: string;
}

interface ActiveCursorTextStream {
  current: ActiveCursorTextSegment | null;
  nextSegment: number;
}

interface ActiveCursorTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly run: CursorAgentSdk.CursorAgentSdkRun;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly startedAt: DateTime.Utc;
  readonly completed: Deferred.Deferred<void, never>;
  readonly itemOrdinals: Map<string, number>;
  readonly tools: Map<string, ActiveCursorToolCall>;
  readonly subagents: Map<string, ActiveCursorSubagent>;
  readonly assistant: ActiveCursorTextStream;
  assistantReply: CursorTransportFailure;
  readonly reasoning: ActiveCursorTextStream;
  /** The user text this run sent, before runtime instructions; absent for /compress and resume. */
  readonly prompt: string | undefined;
  readonly message: string | SDKUserMessage;
  readonly runtimeInstructions: string | undefined;
  compacted: boolean;
  interrupted: boolean;
  finalized: boolean;
  /** The agent's latest turn ended and no new work has started since. */
  turnEnded: boolean;
  readonly session: CursorAgentSdk.CursorAgentSdkSession;
  /** What Cursor billed for this run, summed over its turn-ended updates. */
  usage: CursorTurnUsage | undefined;
}

type CursorTurnUsage = NonNullable<Extract<InteractionUpdate, { type: "turn-ended" }>["usage"]>;

const CURSOR_BACKGROUND_WAIT_INSTRUCTIONS =
  'To wait for a background shell you started (tests, a build), call `t3_background_wait` with `taskIds: ["<shellId or pid>"]` (as strings) before you end your turn. It returns at once, and T3 wakes you when the shell exits. Do not mark work you leave running, or PRs.';

const BACKGROUND_SHELL_DETAIL_COMMAND_MAX_LENGTH = 200;

function cursorBackgroundShellDetail(exit: {
  readonly command: string;
  readonly exitCode: number | undefined;
  readonly outputPath: string | undefined;
}): string {
  const codePoints = [...exit.command];

  const command =
    codePoints.length > BACKGROUND_SHELL_DETAIL_COMMAND_MAX_LENGTH
      ? `${codePoints.slice(0, BACKGROUND_SHELL_DETAIL_COMMAND_MAX_LENGTH).join("")}...`
      : exit.command;

  const exitCode = exit.exitCode === undefined ? "" : ` (exit ${exit.exitCode})`;
  const header = `Background command completed${exitCode}: ${command}`;

  return exit.outputPath === undefined ? header : `${header}\n\nOutput: ${exit.outputPath}`;
}

const addCursorTurnUsage = (
  total: CursorTurnUsage | undefined,
  usage: CursorTurnUsage,
): CursorTurnUsage => {
  if (total === undefined) return usage;

  const reasoningTokens =
    total.reasoningTokens === undefined && usage.reasoningTokens === undefined
      ? undefined
      : (total.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0);

  return reasoningTokens === undefined
    ? {
        inputTokens: total.inputTokens + usage.inputTokens,
        outputTokens: total.outputTokens + usage.outputTokens,
        cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
        cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
      }
    : {
        inputTokens: total.inputTokens + usage.inputTokens,
        outputTokens: total.outputTokens + usage.outputTokens,
        cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
        cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
        reasoningTokens,
      };
};

interface CursorLiveAgent {
  readonly nativeThreadId: string;
  readonly storeCwd: string;
  readonly session: CursorAgentSdk.CursorAgentSdkSession;
}

export interface CursorAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly environment: NodeJS.ProcessEnv;
  readonly getModels?: () => ReadonlyArray<ServerProviderModel>;
  readonly getSdkModels?: () => ReadonlyArray<SDKModel>;
}

type MutablePendingBackgroundTask = {
  -readonly [
    K in keyof NonNullable<OrchestrationV2ProviderThread["pendingBackgroundTasks"]>[number]
  ]: NonNullable<OrchestrationV2ProviderThread["pendingBackgroundTasks"]>[number][K];
};

type MutableCommandExecutionTurnItem = {
  -readonly [
    K in keyof Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>
  ]: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>[K];
};

type MutableFileChangeTurnItem = {
  -readonly [
    K in keyof Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>
  ]: Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>[K];
};

type MutableFileSearchTurnItem = {
  -readonly [
    K in keyof Extract<OrchestrationV2TurnItem, { readonly type: "file_search" }>
  ]: Extract<OrchestrationV2TurnItem, { readonly type: "file_search" }>[K];
};

type MutableDynamicToolTurnItem = {
  -readonly [
    K in keyof Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>
  ]: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>[K];
};

type MutableProviderTurn = {
  -readonly [K in keyof OrchestrationV2ProviderTurn]: OrchestrationV2ProviderTurn[K];
};

interface MutableProviderTurnPayloadInput {
  context: ActiveCursorTurn;
  status: OrchestrationV2ProviderTurn["status"];
  completedAt: DateTime.Utc | null;
  tokenUsage?: OrchestrationV2ProviderTurn["tokenUsage"];
  promptDropped?: true;
}

export const createCursorAdapterV2 = Effect.fn("createCursorAdapterV2")(function* (
  options: CursorAdapterV2Options,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
  const platform = yield* HostProcess.Platform;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const adapterOptions = options;
  const apiKey = adapterOptions.environment.CURSOR_API_KEY?.trim() || undefined;

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: adapterOptions.instanceId,
    driver: CursorAgentSdk.CURSOR_PROVIDER,
    getCapabilities: Effect.fn("CursorAdapter.getCapabilities")(function () {
      return Effect.succeed(CursorProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("CursorAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("CursorAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        const sessionScope = yield* Effect.scope;
        const createdAt = yield* DateTime.now;

        const session = providerSession({
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          now: createdAt,
        });

        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const liveAgent = yield* Ref.make<CursorLiveAgent | null>(null);

        // What the native conversation was told since it started or was last compacted.
        const told = yield* Ref.make<{
          readonly agent: string;
          readonly orchestration: boolean;
          readonly device: boolean;
          readonly backgroundWait: boolean;
          readonly runtime: string | undefined;
        } | null>(null);

        // Servers the team MCP policy rejected, left out of later turns so they skip the failed start.
        const blockedMcpServers = yield* Ref.make<ReadonlySet<string>>(new Set());

        // Cursor drops a run cancelled before its first checkpoint, so the next message carries its prompt.
        const interruptedPrompt = yield* Ref.make<{
          readonly agent: string;
          readonly runId: string;
          readonly text: string;
          readonly message: string | SDKUserMessage;
          readonly runtimeInstructions: string | undefined;
        } | null>(null);

        // A native resume's own run may stop before it checkpoints; the request is still in history.
        const resumedAgent = yield* Ref.make<string | null>(null);
        const warnedUnsupportedSandbox = yield* Ref.make(false);
        const activeTurn = yield* Ref.make<ActiveCursorTurn | null>(null);

        // Background shells the agent left running, by the shell id Cursor gave it.
        const backgroundShells = new Map<
          string,
          {
            readonly providerThreadId: OrchestrationV2ProviderThread["id"];
            readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"];
            readonly pid: number | undefined;
            readonly command: string;
            readonly stop: () => void;
            awaited: boolean;
          }
        >();

        // Runs a Stop ended; a shell they started that is reported only afterwards is stopped too.
        const stoppedRuns = new Set<ProviderAdapter.ProviderAdapterV2TurnInput["runId"]>();
        let latestRunId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | undefined;
        // A Stop or rollback bumps this, which drops wakes still queued behind another run.
        let wakeGeneration = 0;
        const publishedProviderThread = yield* Ref.make<OrchestrationV2ProviderThread | null>(null);
        const planIds = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact["id"]>());

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          Queue.offer(events, event).pipe(Effect.asVoid);

        const withBackgroundShells = (
          providerThread: OrchestrationV2ProviderThread,
        ): OrchestrationV2ProviderThread => ({
          ...providerThread,
          pendingBackgroundTasks: [...backgroundShells].flatMap(([taskId, shell]) => {
            if (shell.providerThreadId !== providerThread.id) return [];

            const task: MutablePendingBackgroundTask = {
              taskId,
              kind: "command",
              command: shell.command,
            };

            const trimmedCommand = shell.command.trim();

            if (trimmedCommand.length > 0) task.description = trimmedCommand;

            if (shell.awaited) task.awaited = true;

            return [task];
          }),
        });

        let startupPhase: string | undefined;

        // `launch` describes the next turn, so an open turn (one being stopped too) never shows it.
        const nextTurnLaunches = () => {
          const live = Ref.getUnsafe(liveAgent);

          return (
            Ref.getUnsafe(activeTurn) === null &&
            (live === null || live.session.isAlive?.() === false)
          );
        };

        const emitStartupPhase = Effect.fn("CursorAdapterV2.emitStartupPhase")(function* (
          requested: string | undefined,
        ) {
          const phase = requested ?? (nextTurnLaunches() ? "launch" : undefined);

          if (phase === startupPhase) return;
          startupPhase = phase;
          yield* emitProviderEvent({
            type: "provider_session.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            providerSession:
              phase === undefined
                ? { ...session, updatedAt: yield* DateTime.now }
                : { ...session, startupPhase: phase, updatedAt: yield* DateTime.now },
          });
        });

        const reportAgentGone = Effect.suspend(() =>
          startupPhase === undefined ? emitStartupPhase(undefined) : Effect.void,
        );

        const emitProviderThread = Effect.fn("CursorAdapterV2.emitProviderThread")(function* (
          providerThread: OrchestrationV2ProviderThread,
          sessionScoped = false,
        ) {
          const listed = withBackgroundShells(providerThread);
          yield* Ref.set(publishedProviderThread, listed);
          yield* emitProviderEvent(
            sessionScoped
              ? {
                  type: "provider_thread.updated",
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  providerThread: listed,
                  sessionScoped: true,
                }
              : {
                  type: "provider_thread.updated",
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  providerThread: listed,
                },
          );
        });

        const publishBackgroundShells = Effect.fn("CursorAdapterV2.publishBackgroundShells")(
          function* (providerThreadId: OrchestrationV2ProviderThread["id"]) {
            const published = yield* Ref.get(publishedProviderThread);

            if (published?.id !== providerThreadId) return;
            const turn = yield* Ref.get(activeTurn);
            // No run reads this stream between turns, so the session stores the snapshot itself.
            yield* emitProviderThread(
              { ...published, updatedAt: yield* DateTime.now },
              turn === null || turn.finalized,
            );
          },
        );

        const onBackgroundShell = Effect.fn("CursorAdapterV2.onBackgroundShell")(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
          shell: CursorAgentSdk.CursorBackgroundShellEvent,
        ) {
          const providerThreadId = turnInput.providerThread.id;

          if (shell.type === "started") {
            if (stoppedRuns.has(turnInput.runId)) return shell.stop();
            backgroundShells.set(shell.id, {
              providerThreadId,
              runId: turnInput.runId,
              pid: shell.pid,
              command: shell.command,
              stop: shell.stop,
              awaited: false,
            });

            return yield* publishBackgroundShells(providerThreadId);
          }

          const started = backgroundShells.get(shell.id);

          if (started === undefined) return;
          backgroundShells.delete(shell.id);
          yield* publishBackgroundShells(providerThreadId);

          // Nobody waits to hear about a shell the agent or a Stop killed.
          if (shell.stopped) return;
          // The run that started it is still working, so the agent can read the result itself.
          const turn = yield* Ref.get(activeTurn);

          if (
            turn !== null &&
            !turn.finalized &&
            !turn.turnEnded &&
            turn.input.runId === started.runId
          ) {
            return;
          }

          const generation = wakeGeneration;
          yield* continuationRequests.offer({
            threadId: turnInput.threadId,
            providerThreadId,
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            dispatchIfCurrent: (dispatch) =>
              generation === wakeGeneration ? Effect.asSome(dispatch) : Effect.succeedNone,
            // Cursor starts a new run from this text, so nothing is buffered.
            delivery: "message_text",
            detail: cursorBackgroundShellDetail(shell),
            notification: {
              ...backgroundWorkNotification([
                {
                  kind: "command",
                  label: shell.command,
                  outcome:
                    shell.exitCode === 0
                      ? "completed"
                      : shell.exitCode === undefined
                        ? "unknown"
                        : "failed",
                  exitCode: shell.exitCode,
                },
              ]),
              detail: shell.command,
            },
          });
        });

        const stopBackgroundShells = (providerThreadId?: OrchestrationV2ProviderThread["id"]) =>
          Effect.sync(() => {
            wakeGeneration += 1;

            for (const shell of backgroundShells.values()) {
              if (providerThreadId === undefined || shell.providerThreadId === providerThreadId) {
                shell.stop();
              }
            }
          });

        const resolveItemOrdinal = (context: ActiveCursorTurn, nativeItemId: string) =>
          Effect.sync(() => {
            const existing = context.itemOrdinals.get(nativeItemId);

            if (existing !== undefined) {
              return existing;
            }

            const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
            context.itemOrdinals.set(nativeItemId, ordinal);

            return ordinal;
          });

        const emitNotice = Effect.fnUntraced(function* (context: ActiveCursorTurn, text: string) {
          const nativeItemId = `notice:${context.run.runId}:${context.itemOrdinals.size}`;
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeItemId,
              }),
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: {
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              level: "warning",
              message: text,
            },
          });
        });

        const resolvePlanId = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          nativeItemId: string,
        ) {
          const existing = (yield* Ref.get(planIds)).get(nativeItemId);

          if (existing !== undefined) {
            return existing;
          }

          const planId = yield* idAllocator.allocate.plan({
            threadId: context.input.threadId,
            runId: context.input.runId,
            driver: CursorAgentSdk.CURSOR_PROVIDER,
          });

          yield* Ref.update(planIds, (current) => {
            const updated = new Map(current);
            updated.set(nativeItemId, planId);

            return updated;
          });

          return planId;
        });

        const parentTarget = (context: ActiveCursorTurn): CursorProjectionTarget => ({
          threadId: context.input.threadId,
          runId: context.input.runId,
          rootNodeId: context.input.rootNodeId,
          parentNodeId: context.input.rootNodeId,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
        });

        const childProjectionTarget = (subagent: ActiveCursorSubagent): CursorProjectionTarget => ({
          threadId: subagent.childThreadId,
          runId: null,
          rootNodeId: subagent.childRootNodeId,
          parentNodeId: subagent.childRootNodeId,
          providerThreadId: null,
          providerTurnId: null,
        });

        const emitAssistant = Effect.fnUntraced(function* (
          target: CursorProjectionTarget,
          segment: ActiveCursorTextSegment | null,
          completed: boolean,
        ) {
          if (segment === null || segment.text.length === 0) {
            return;
          }

          const now = yield* DateTime.now;

          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });

          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });

          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });

          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: segment.nativeItemId,
            strength: "weak" as const,
          };

          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: nodeId,
              threadId: target.threadId,
              runId: target.runId,
              parentNodeId: target.parentNodeId,
              rootNodeId: target.rootNodeId,
              kind: "assistant_message",
              status: completed ? "completed" : "running",
              countsForRun: false,
              providerThreadId: target.providerThreadId,
              providerTurnId: target.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: segment.startedAt,
              completedAt: completed ? now : null,
            },
          });
          yield* emitProviderEvent({
            type: "message.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            message: {
              createdBy: "agent",
              creationSource: "provider",
              id: messageId,
              threadId: target.threadId,
              runId: target.runId,
              nodeId,
              role: "assistant",
              text: segment.text,
              attachments: [],
              streaming: !completed,
              createdAt: segment.startedAt,
              updatedAt: now,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: target.threadId,
              runId: target.runId,
              nodeId,
              providerThreadId: target.providerThreadId,
              providerTurnId: target.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: segment.ordinal,
              status: completed ? "completed" : "running",
              title: null,
              startedAt: segment.startedAt,
              completedAt: completed ? now : null,
              updatedAt: now,
              type: "assistant_message",
              messageId,
              text: segment.text,
              streaming: !completed,
            },
          });
        });

        const emitReasoning = Effect.fnUntraced(function* (
          target: CursorProjectionTarget,
          segment: ActiveCursorTextSegment | null,
          completed: boolean,
        ) {
          if (segment === null || segment.text.length === 0) {
            return;
          }

          const now = yield* DateTime.now;

          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });

          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: segment.nativeItemId,
          });

          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: segment.nativeItemId,
            strength: "weak" as const,
          };

          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: nodeId,
              threadId: target.threadId,
              runId: target.runId,
              parentNodeId: target.parentNodeId,
              rootNodeId: target.rootNodeId,
              kind: "reasoning",
              status: completed ? "completed" : "running",
              countsForRun: false,
              providerThreadId: target.providerThreadId,
              providerTurnId: target.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: segment.startedAt,
              completedAt: completed ? now : null,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: target.threadId,
              runId: target.runId,
              nodeId,
              providerThreadId: target.providerThreadId,
              providerTurnId: target.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: segment.ordinal,
              status: completed ? "completed" : "running",
              title: null,
              startedAt: segment.startedAt,
              completedAt: completed ? now : null,
              updatedAt: now,
              type: "reasoning",
              text: segment.text,
              streaming: !completed,
            },
          });
        });

        const appendTextSegment = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly stream: ActiveCursorTextStream;
          readonly kind: "assistant" | "reasoning";
          readonly text: string;
        }) {
          if (input.stream.current === null) {
            input.stream.nextSegment += 1;
            const nativeItemId = `${input.kind}:${input.context.run.runId}:${input.stream.nextSegment}`;
            input.stream.current = {
              nativeItemId,
              startedAt: yield* DateTime.now,
              ordinal: yield* resolveItemOrdinal(input.context, nativeItemId),
              text: "",
            };
          }

          input.stream.current.text += input.text;
        });

        const completeAssistant = Effect.fnUntraced(function* (context: ActiveCursorTurn) {
          if (context.assistant.current === null) {
            return;
          }

          yield* emitAssistant(parentTarget(context), context.assistant.current, true);
          context.assistant.current = null;
        });

        const completeReasoning = Effect.fnUntraced(function* (context: ActiveCursorTurn) {
          if (context.reasoning.current === null) {
            return;
          }

          yield* emitReasoning(parentTarget(context), context.reasoning.current, true);
          context.reasoning.current = null;
        });

        const emitToolArtifacts = Effect.fnUntraced(function* (input: {
          readonly active: ActiveCursorToolCall;
          readonly completed: boolean;
          readonly unfinishedStatus?: "interrupted" | "failed" | "cancelled";
        }) {
          const { active } = input;
          const toolCall = active.toolCall;
          const now = yield* DateTime.now;
          const failed = input.completed && cursorToolFailed(toolCall);

          const status = !input.completed
            ? "running"
            : (input.unfinishedStatus ?? (failed ? "failed" : "completed"));

          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: active.callId,
          });

          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId: active.callId,
          });

          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: active.callId,
            strength: "strong" as const,
          };

          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: active.target.threadId,
            runId: active.target.runId,
            parentNodeId: active.target.parentNodeId,
            rootNodeId: active.target.rootNodeId,
            kind: "tool_call",
            status,
            countsForRun: false,
            providerThreadId: active.target.providerThreadId,
            providerTurnId: active.target.providerTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: active.startedAt,
            completedAt: input.completed ? now : null,
          };

          const base = {
            id: turnItemId,
            threadId: active.target.threadId,
            runId: active.target.runId,
            nodeId,
            providerThreadId: active.target.providerThreadId,
            providerTurnId: active.target.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal: active.ordinal,
            status,
            title: null,
            startedAt: active.startedAt,
            completedAt: input.completed ? now : null,
            updatedAt: now,
          } satisfies Pick<
            OrchestrationV2TurnItem,
            | "id"
            | "threadId"
            | "runId"
            | "nodeId"
            | "providerThreadId"
            | "providerTurnId"
            | "nativeItemRef"
            | "parentItemId"
            | "ordinal"
            | "status"
            | "title"
            | "startedAt"
            | "completedAt"
            | "updatedAt"
          >;

          const outputText =
            cursorToolOutputText(toolCall) || streamedOutputTail(active.streamedOutput);

          let turnItem: OrchestrationV2TurnItem;

          switch (toolCall.type) {
            case "shell": {
              const commandItem: MutableCommandExecutionTurnItem = {
                ...base,
                type: "command_execution",
                input: toolCall.args.command,
              };

              if (outputText.length > 0) commandItem.output = outputText;

              if (toolCall.result?.status === "success") {
                commandItem.exitCode = toolCall.result.value.exitCode;
              }

              turnItem = commandItem;
              break;
            }

            case "write":
            case "delete":
            case "edit":
            case "generateImage": {
              const fileItem: MutableFileChangeTurnItem = {
                ...base,
                type: "file_change",
                fileName: cursorToolFileName(toolCall),
              };

              if (toolCall.type === "edit" && toolCall.result?.status === "success") {
                if (toolCall.result.value.linesAdded !== undefined) {
                  fileItem.additions = toolCall.result.value.linesAdded;
                }

                if (toolCall.result.value.linesRemoved !== undefined) {
                  fileItem.deletions = toolCall.result.value.linesRemoved;
                }

                if (toolCall.result.value.diffString !== undefined) {
                  fileItem.diffStr = toolCall.result.value.diffString;
                }
              } else if (toolCall.result?.status === "error" && outputText.trim().length > 0) {
                fileItem.diffStr = outputText;
              }

              if (toolCall.type === "write") {
                fileItem.newStr = toolCall.args.fileText;
              }

              turnItem = fileItem;
              break;
            }

            case "read":
              turnItem =
                cursorToolOutput(toolCall) === undefined
                  ? {
                      ...base,
                      title: formatReadToolLabel(toolCall.args.path),
                      type: "dynamic_tool",
                      toolName: "Read",
                      input: toolCall.args,
                    }
                  : {
                      ...base,
                      title: formatReadToolLabel(toolCall.args.path),
                      type: "dynamic_tool",
                      toolName: "Read",
                      input: toolCall.args,
                      output: cursorToolOutput(toolCall),
                    };
              break;
            case "glob":
            case "grep":
            case "ls":
            case "readLints":
            case "semSearch": {
              const pattern = cursorToolSearchPattern(toolCall);

              const searchPath = Match.value(toolCall).pipe(
                Match.when({ type: "grep" }, (grepCall) => grepCall.args.path),
                Match.when({ type: "glob" }, (globCall) => globCall.args.targetDirectory),
                Match.when({ type: "semSearch" }, (semCall) =>
                  semCall.args.targetDirectories?.join(", "),
                ),
                Match.orElse(() => pattern),
              );

              const results =
                toolCall.result?.status === "error" && outputText.trim().length > 0
                  ? [{ fileName: searchPath?.trim() || ".", preview: outputText }]
                  : cursorToolSearchResults(toolCall, path);

              const searchItem: MutableFileSearchTurnItem = {
                ...base,
                title:
                  formatSearchToolLabel(
                    pattern === undefined
                      ? { input: toolCall.args }
                      : { input: toolCall.args, pattern },
                  ) ?? null,
                type: "file_search",
              };

              if (pattern !== undefined) searchItem.pattern = pattern;

              if (results.length > 0) searchItem.results = [...results];
              turnItem = searchItem;
              break;
            }

            default: {
              const dynamicItem: MutableDynamicToolTurnItem = {
                ...base,
                type: "dynamic_tool",
                toolName: cursorToolName(toolCall),
                input: toolCall.type === "mcp" ? (toolCall.args.args ?? {}) : toolCall.args,
              };

              if (toolCall.type === "mcp") {
                Object.assign(
                  dynamicItem,
                  mcpToolPresentation({
                    serverName: toolCall.args.providerIdentifier,
                    toolName: toolCall.args.toolName,
                  }),
                );
              }

              const output = cursorToolOutput(toolCall);

              if (output !== undefined) dynamicItem.output = output;
              turnItem = dynamicItem;
            }
          }

          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem,
          });
        });

        const ensureToolStarted = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          callId: string,
          toolCall: ToolCall,
        ) {
          const existing = context.tools.get(callId);

          if (existing !== undefined) {
            existing.toolCall = toolCall;

            return existing;
          }

          const startedAt = yield* DateTime.now;

          const active: ActiveCursorToolCall = {
            callId,
            toolCall,
            target: parentTarget(context),
            ordinal: yield* resolveItemOrdinal(context, callId),
            startedAt,
            streamedOutput: "",
          };

          context.tools.set(callId, active);
          yield* emitToolArtifacts({ active, completed: false });

          return active;
        });

        const emitPlanArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly callId: string;
          readonly markdown: string;
          readonly completed: boolean;
          readonly failed: boolean;
        }) {
          const nativeItemId = `plan:${input.callId}`;
          const now = yield* DateTime.now;
          const planId = yield* resolvePlanId(input.context, nativeItemId);
          const ordinal = yield* resolveItemOrdinal(input.context, nativeItemId);

          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId,
          });

          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId,
          });

          const status = input.failed ? "failed" : input.completed ? "completed" : "running";

          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: input.callId,
            strength: "strong" as const,
          };

          const plan: OrchestrationV2PlanArtifact = {
            id: planId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            kind: "proposed_plan",
            status: input.completed ? "active" : "draft",
            markdown: input.markdown,
          };

          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              rootNodeId: input.context.input.rootNodeId,
              kind: "plan",
              status,
              countsForRun: false,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
            },
          });
          yield* emitProviderEvent({
            type: "plan.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            plan,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
              updatedAt: now,
              type: "proposed_plan",
              planId,
              markdown: input.markdown,
              streaming: !input.completed,
            },
          });
        });

        const emitTodoArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly callId: string;
          readonly toolCall: Extract<ToolCall, { readonly type: "updateTodos" }>;
          readonly completed: boolean;
          readonly failed: boolean;
        }) {
          const nativeItemId = `todos:${input.callId}`;
          const now = yield* DateTime.now;
          const planId = yield* resolvePlanId(input.context, nativeItemId);
          const ordinal = yield* resolveItemOrdinal(input.context, nativeItemId);

          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId,
          });

          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeItemId,
          });

          const status = input.failed ? "failed" : input.completed ? "completed" : "running";
          const steps = cursorTodoSteps(input.toolCall);

          const nativeItemRef = {
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            nativeId: input.callId,
            strength: "strong" as const,
          };

          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              rootNodeId: input.context.input.rootNodeId,
              kind: "todo_list",
              status,
              countsForRun: false,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
            },
          });
          yield* emitProviderEvent({
            type: "plan.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            plan: {
              id: planId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              kind: "todo_list",
              status: input.completed ? "active" : "draft",
              steps: [...steps],
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status,
              title: null,
              startedAt: input.context.startedAt,
              completedAt: input.completed ? now : null,
              updatedAt: now,
              type: "todo_list",
              planId,
              steps: [...steps],
            },
          });
        });

        const emitSubagent = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly callId: string;
          readonly toolCall: Extract<ToolCall, { readonly type: "task" }>;
          readonly completed: boolean;
          readonly status?: OrchestrationV2Subagent["status"];
        }) {
          const args = input.toolCall.args;

          const result =
            input.toolCall.result?.status === "success" ? input.toolCall.result.value : undefined;

          const existing = input.context.subagents.get(input.callId);

          if (
            existing !== undefined &&
            !isOrchestrationV2WorkActive(existing.task.status) &&
            !input.completed
          )
            return;
          const now = yield* DateTime.now;

          const status: OrchestrationV2Subagent["status"] =
            input.status ??
            (input.completed
              ? cursorToolFailed(input.toolCall)
                ? "failed"
                : "completed"
              : "running");

          const resultParts = [
            ...assistantTextsFromConversationSteps(result?.conversationSteps ?? []),
            ...(result?.resultSuffix === undefined ? [] : [result.resultSuffix]),
          ].filter((part) => part.trim().length > 0);

          const resultText = resultParts.join("\n");
          const nativeItemId = input.callId;

          const nodeId =
            existing?.task.id ??
            idAllocator.derive.nodeFromProviderItem({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeItemId,
            });

          const childRootNodeId =
            existing?.childRootNodeId ??
            idAllocator.derive.nodeFromProviderItem({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeItemId: `${nativeItemId}:child-root`,
            });

          const childThreadId =
            existing?.childThreadId ??
            idAllocator.derive.subagentThread({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeThreadId: `${input.context.run.runId}:task:${input.callId}`,
            });

          const task: OrchestrationV2Subagent = {
            ...(existing?.task ?? {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeId: input.callId,
                strength: "strong" as const,
              },
              prompt: args.prompt,
              title: args.description,
              result: null,
              startedAt: now,
            }),
            model: args.model?.trim() || existing?.task.model || null,
            nativeTaskRef: {
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeId: input.callId,
              strength: "strong" as const,
            },
            status,
            result: resultText.length === 0 ? (existing?.task.result ?? null) : resultText,
            completedAt: input.completed ? (existing?.task.completedAt ?? now) : null,
            updatedAt: now,
          };

          const subagent: ActiveCursorSubagent = {
            task,
            toolCall: input.toolCall,
            callId: input.callId,
            childThreadId,
            childRootNodeId,
            turnItemId:
              existing?.turnItemId ??
              idAllocator.derive.turnItemFromProviderItem({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeItemId,
              }),
            turnItemOrdinal:
              existing?.turnItemOrdinal ?? (yield* resolveItemOrdinal(input.context, nativeItemId)),
            nextChildOrdinal: existing?.nextChildOrdinal ?? 100,
            resultProjected: existing?.resultProjected ?? false,
            liveToolCallIds: existing?.liveToolCallIds ?? new Set(),
            streamedAssistantText: existing?.streamedAssistantText ?? "",
            tools: existing?.tools ?? new Map(),
            assistant: existing?.assistant ?? { current: null, nextSegment: 0 },
            reasoning: existing?.reasoning ?? { current: null, nextSegment: 0 },
          };

          input.context.subagents.set(input.callId, subagent);

          if (existing === undefined) {
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              appThread: makeSubagentChildThread({
                parentThread: input.context.input.appThread,
                childThreadId,
                parentNodeId: nodeId,
                activeProviderThreadId: null,
                providerInstanceId: input.context.input.modelSelection.instanceId,
                modelSelection: input.context.input.modelSelection,
                title: subagentThreadTitle({
                  parentTitle: input.context.input.appThread.title,
                  title: args.description,
                  prompt: args.prompt,
                  ordinal: input.context.subagents.size,
                }),
                now,
                createdBy: "agent",
                creationSource: "provider",
              }),
            });
            const promptNativeId = `${nativeItemId}:prompt`;

            const promptArtifacts = makeSubagentConversationArtifacts({
              senderThreadId: input.context.input.threadId,
              messageId: idAllocator.derive.messageFromProviderItem({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeItemId: promptNativeId,
              }),
              turnItemId: idAllocator.derive.turnItemFromProviderItem({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeItemId: promptNativeId,
              }),
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: {
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                nativeId: promptNativeId,
                strength: "weak",
              },
              role: "user",
              text: args.prompt,
              ordinal: 100,
              now,
            });

            yield* emitProviderEvent({
              type: "message.updated",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              message: promptArtifacts.message,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              turnItem: promptArtifacts.turnItem,
            });
          }

          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              parentNodeId: input.context.input.rootNodeId,
              rootNodeId: input.context.input.rootNodeId,
              kind: "subagent",
              status,
              countsForRun: false,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            node: {
              id: childRootNodeId,
              threadId: childThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: childRootNodeId,
              kind: "root_turn",
              status,
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            subagent: task,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            turnItem: {
              id: subagent.turnItemId,
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              nodeId,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: input.context.providerTurnId,
              nativeItemRef: task.nativeTaskRef,
              parentItemId: null,
              ordinal: subagent.turnItemOrdinal,
              status,
              title: task.title,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
              updatedAt: now,
              type: "subagent",
              subagentId: task.id,
              origin: task.origin,
              driver: task.driver,
              providerInstanceId: task.providerInstanceId,
              childThreadId,
              prompt: task.prompt,
              result: task.result,
            },
          });

          if (input.completed && !subagent.resultProjected) {
            yield* completeSubagentReasoning(subagent);
            yield* completeSubagentAssistant(subagent);

            // A tool with neither a live completion nor a saved step has an unknown outcome.
            const unfinishedStatus =
              status === "interrupted" || status === "failed" || status === "cancelled"
                ? status
                : "interrupted";

            const savedTools = toolCallsFromConversationSteps(result?.conversationSteps ?? []);

            for (const tool of subagent.tools.values()) {
              const saved = savedTools.find(
                (nestedTool) => `${nativeItemId}:child-tool:${nestedTool.callId}` === tool.callId,
              );

              if (saved !== undefined) {
                tool.toolCall = saved.toolCall;
              }

              yield* emitToolArtifacts(
                saved === undefined
                  ? { active: tool, completed: true, unfinishedStatus }
                  : { active: tool, completed: true },
              );
            }

            subagent.tools.clear();

            for (const [index, nestedTool] of savedTools.entries()) {
              if (subagent.liveToolCallIds.has(nestedTool.callId)) {
                continue;
              }

              const callId = `${nativeItemId}:child-tool:${nestedTool.callId || index + 1}`;
              const startedAt = task.startedAt ?? now;

              const active: ActiveCursorToolCall = {
                callId,
                toolCall: nestedTool.toolCall,
                target: childProjectionTarget(subagent),
                ordinal: ++subagent.nextChildOrdinal,
                startedAt,
                streamedOutput: "",
              };

              yield* emitToolArtifacts({ active, completed: true });
            }

            const unstreamedResult = resultParts
              .filter((part) => !subagent.streamedAssistantText.includes(part.trim()))
              .join("\n");

            if (unstreamedResult.length > 0) {
              const resultNativeId = `${nativeItemId}:result`;

              const resultArtifacts = makeSubagentConversationArtifacts({
                messageId: idAllocator.derive.messageFromProviderItem({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  nativeItemId: resultNativeId,
                }),
                turnItemId: idAllocator.derive.turnItemFromProviderItem({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  nativeItemId: resultNativeId,
                }),
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: {
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  nativeId: resultNativeId,
                  strength: "weak",
                },
                role: "assistant",
                text: unstreamedResult,
                ordinal: ++subagent.nextChildOrdinal,
                now,
              });

              yield* emitProviderEvent({
                type: "message.updated",
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                message: resultArtifacts.message,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                turnItem: resultArtifacts.turnItem,
              });
            }

            subagent.resultProjected = true;
          }
        });

        const appendSubagentText = Effect.fnUntraced(function* (input: {
          readonly subagent: ActiveCursorSubagent;
          readonly stream: ActiveCursorTextStream;
          readonly kind: "assistant" | "reasoning";
          readonly text: string;
        }) {
          if (input.stream.current === null) {
            input.stream.nextSegment += 1;
            input.stream.current = {
              nativeItemId: `${input.subagent.callId}:${input.kind}:${input.stream.nextSegment}`,
              startedAt: yield* DateTime.now,
              ordinal: ++input.subagent.nextChildOrdinal,
              text: "",
            };
          }

          input.stream.current.text += input.text;
        });

        const completeSubagentAssistant = Effect.fnUntraced(function* (
          subagent: ActiveCursorSubagent,
        ) {
          if (subagent.assistant.current === null) {
            return;
          }

          yield* emitAssistant(childProjectionTarget(subagent), subagent.assistant.current, true);
          subagent.assistant.current = null;
        });

        const completeSubagentReasoning = Effect.fnUntraced(function* (
          subagent: ActiveCursorSubagent,
        ) {
          if (subagent.reasoning.current === null) {
            return;
          }

          yield* emitReasoning(childProjectionTarget(subagent), subagent.reasoning.current, true);
          subagent.reasoning.current = null;
        });

        const handleTaskUpdate = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          update: Extract<InteractionUpdate, { readonly type: "tool-call-delta" }>,
        ) {
          const subagent = context.subagents.get(update.callId);

          if (subagent === undefined || !isOrchestrationV2WorkActive(subagent.task.status)) {
            return;
          }

          const taskUpdate = update.taskUpdate;

          switch (taskUpdate.type) {
            case "text-delta":
              subagent.streamedAssistantText += taskUpdate.text;
              yield* completeSubagentReasoning(subagent);
              yield* appendSubagentText({
                subagent,
                stream: subagent.assistant,
                kind: "assistant",
                text: taskUpdate.text,
              });
              yield* emitAssistant(
                childProjectionTarget(subagent),
                subagent.assistant.current,
                false,
              );

              return;
            case "thinking-delta":
              yield* completeSubagentAssistant(subagent);
              yield* appendSubagentText({
                subagent,
                stream: subagent.reasoning,
                kind: "reasoning",
                text: taskUpdate.text,
              });
              yield* emitReasoning(
                childProjectionTarget(subagent),
                subagent.reasoning.current,
                false,
              );

              return;
            case "thinking-completed":
              yield* completeSubagentReasoning(subagent);

              return;
            case "step-completed":
              yield* completeSubagentAssistant(subagent);
              yield* completeSubagentReasoning(subagent);

              return;
            case "tool-call-started":
            case "partial-tool-call":
            case "tool-call-completed": {
              subagent.liveToolCallIds.add(taskUpdate.callId);
              yield* completeSubagentAssistant(subagent);
              yield* completeSubagentReasoning(subagent);
              const nestedCallId = `${subagent.callId}:child-tool:${taskUpdate.callId}`;
              const completed = taskUpdate.type === "tool-call-completed";
              let active = subagent.tools.get(nestedCallId);

              if (active === undefined) {
                active = {
                  callId: nestedCallId,
                  toolCall: taskUpdate.toolCall,
                  target: childProjectionTarget(subagent),
                  ordinal: ++subagent.nextChildOrdinal,
                  startedAt: yield* DateTime.now,
                  streamedOutput: "",
                };
                subagent.tools.set(nestedCallId, active);
                yield* emitToolArtifacts({ active, completed: false });
              }

              active.toolCall = taskUpdate.toolCall;

              if (taskUpdate.type !== "tool-call-started") {
                yield* emitToolArtifacts({ active, completed });
              }

              if (completed) {
                subagent.tools.delete(nestedCallId);
              }

              return;
            }

            default:
              return;
          }
        });

        const handleToolUpdate = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          update: Extract<
            InteractionUpdate,
            {
              readonly type: "tool-call-started" | "partial-tool-call" | "tool-call-completed";
            }
          >,
        ) {
          const completed = update.type === "tool-call-completed";
          const toolCall = update.toolCall;

          switch (toolCall.type) {
            case "createPlan":
              yield* emitPlanArtifacts({
                context,
                callId: update.callId,
                markdown: toolCall.args.plan,
                completed,
                failed: completed && cursorToolFailed(toolCall),
              });

              return;
            case "updateTodos":
              yield* emitTodoArtifacts({
                context,
                callId: update.callId,
                toolCall,
                completed,
                failed: completed && cursorToolFailed(toolCall),
              });

              return;
            case "task":
              if (update.type === "partial-tool-call") {
                return;
              }

              yield* emitSubagent({
                context,
                callId: update.callId,
                toolCall,
                completed,
              });

              return;
            default: {
              const active = yield* ensureToolStarted(context, update.callId, toolCall);
              active.toolCall = toolCall;

              if (update.type !== "tool-call-started") {
                yield* emitToolArtifacts({ active, completed });
              }

              if (completed) {
                context.tools.delete(update.callId);
              }
            }
          }
        });

        const shellOutputText = (
          update: Extract<InteractionUpdate, { readonly type: "shell-output-delta" }>,
        ): string =>
          Option.match(decodeShellOutputEvent(update.event), {
            onNone: () => "",
            onSome: ({ value }) => value.data,
          });

        const handleInteractionUpdate = Effect.fnUntraced(function* (
          context: ActiveCursorTurn,
          update: InteractionUpdate,
        ) {
          if (context.finalized) {
            return;
          }

          if (update.type === "turn-ended") {
            context.turnEnded = true;

            if (update.usage !== undefined) {
              context.usage = addCursorTurnUsage(context.usage, update.usage);
            }
          } else if (
            update.type === "step-started" ||
            update.type === "user-message-appended" ||
            update.type === "text-delta" ||
            update.type === "thinking-delta" ||
            update.type === "partial-tool-call" ||
            update.type === "tool-call-started" ||
            update.type === "tool-call-delta"
          ) {
            context.turnEnded = false;
          }

          switch (update.type) {
            case "text-delta":
              // Classify each assistant message on its own, so earlier
              // commentary does not hide a later standalone transport dump.
              if (context.assistant.current === null) {
                context.assistantReply = new CursorTransportFailure();
              }

              context.assistantReply.push(update.text);
              yield* completeReasoning(context);
              yield* appendTextSegment({
                context,
                stream: context.assistant,
                kind: "assistant",
                text: update.text,
              });
              yield* emitAssistant(parentTarget(context), context.assistant.current, false);

              return;
            case "thinking-delta":
              yield* completeAssistant(context);
              yield* appendTextSegment({
                context,
                stream: context.reasoning,
                kind: "reasoning",
                text: update.text,
              });
              yield* emitReasoning(parentTarget(context), context.reasoning.current, false);

              return;
            case "thinking-completed":
              yield* completeReasoning(context);

              return;
            case "tool-call-started":
            case "partial-tool-call":
            case "tool-call-completed":
              yield* completeAssistant(context);
              yield* completeReasoning(context);
              yield* handleToolUpdate(context, update);

              return;
            case "tool-call-delta":
              yield* handleTaskUpdate(context, update);

              return;
            case "step-completed":
            case "turn-ended":
              yield* completeAssistant(context);
              yield* completeReasoning(context);

              return;
            case "summary-completed":
              if (update.failed !== true) {
                context.compacted = true;
                yield* Ref.set(told, {
                  agent: context.run.agentId,
                  orchestration: false,
                  device: false,
                  backgroundWait: false,
                  runtime: undefined,
                });
                yield* Ref.update(interruptedPrompt, (current) =>
                  current?.agent === context.run.agentId
                    ? { ...current, runtimeInstructions: undefined }
                    : current,
                );
              }

              return;
            case "shell-tool-call-delta":
            case "shell-output-delta": {
              const toolCallId =
                update.type === "shell-tool-call-delta" ? update.callId : update.event.toolCallId;

              const shell = Predicate.isString(toolCallId)
                ? context.tools.get(toolCallId)
                : Array.from(context.tools.values())
                    .toReversed()
                    .find((candidate) => candidate.toolCall.type === "shell");

              if (shell?.toolCall.type !== "shell") {
                return;
              }

              const chunk =
                update.type === "shell-tool-call-delta" ? update.content : shellOutputText(update);

              if (chunk.length === 0) return;
              // Persist output once; live hub deltas avoid quadratic event-store growth.
              shell.streamedOutput += chunk;

              // Trimming on every chunk would flatten and copy the whole tail each time.
              if (shell.streamedOutput.length > 2 * MAX_CURSOR_STREAMED_OUTPUT_CHARS) {
                shell.streamedOutput = streamedOutputTail(shell.streamedOutput);
              }

              yield* emitProviderEvent({
                type: "command_output.delta",
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                threadId: shell.target.threadId,
                itemId: idAllocator.derive.turnItemFromProviderItem({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  nativeItemId: shell.callId,
                }),
                chunk,
              });

              return;
            }

            default:
              return;
          }
        });

        const providerTurnPayload = (input: {
          readonly context: ActiveCursorTurn;
          readonly status: OrchestrationV2ProviderTurn["status"];
          readonly completedAt: DateTime.Utc | null;
          readonly tokenUsage?: OrchestrationV2ProviderTurn["tokenUsage"];
          readonly promptDropped?: true;
        }): OrchestrationV2ProviderTurn => {
          const payload: MutableProviderTurn = {
            id: input.context.providerTurnId,
            providerThreadId: input.context.input.providerThread.id,
            nodeId: input.context.input.rootNodeId,
            runAttemptId: input.context.input.attemptId,
            nativeTurnRef: {
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeId: input.context.run.runId,
              strength: "strong",
            },
            ordinal: input.context.input.providerTurnOrdinal,
            status: input.status,
            startedAt: input.context.startedAt,
            completedAt: input.completedAt,
          };

          if (input.tokenUsage !== undefined) payload.tokenUsage = input.tokenUsage;

          if (input.promptDropped === true) payload.promptDropped = true;

          if (input.completedAt !== null && input.context.usage !== undefined) {
            const usageStatus = input.status === "completed" ? "complete" : "partial";

            payload.turnTokenUsage =
              input.context.usage.reasoningTokens === undefined
                ? {
                    usageScope: "main_agent",
                    usageStatus,
                    // Cursor's inputTokens already include cache reads and writes.
                    inputTokens: input.context.usage.inputTokens,
                    cachedInputTokens: input.context.usage.cacheReadTokens,
                    cacheCreationTokens: input.context.usage.cacheWriteTokens,
                    outputTokens: input.context.usage.outputTokens,
                    hasSubagents: input.context.subagents.size > 0,
                  }
                : {
                    usageScope: "main_agent",
                    usageStatus,
                    // Cursor's inputTokens already include cache reads and writes.
                    inputTokens: input.context.usage.inputTokens,
                    cachedInputTokens: input.context.usage.cacheReadTokens,
                    cacheCreationTokens: input.context.usage.cacheWriteTokens,
                    outputTokens: input.context.usage.outputTokens,
                    reasoningTokens: input.context.usage.reasoningTokens,
                    hasSubagents: input.context.subagents.size > 0,
                  };
          }

          return payload;
        };

        const finalizeTurn = Effect.fnUntraced(function* (input: {
          readonly context: ActiveCursorTurn;
          readonly status: Extract<
            OrchestrationV2ProviderTurn["status"],
            "completed" | "interrupted" | "failed" | "cancelled"
          >;
          readonly failure?: OrchestrationV2ProviderFailure;
          readonly threadDisposition?: "reusable" | "broken";
        }) {
          if (input.context.finalized) {
            return;
          }

          input.context.finalized = true;
          const completedAt = yield* DateTime.now;

          for (const tool of input.context.tools.values()) {
            yield* emitToolArtifacts({
              active: tool,
              completed: true,
              // No completion event means the tool outcome is unknown.
              unfinishedStatus: input.status === "completed" ? "interrupted" : input.status,
            });
          }

          input.context.tools.clear();

          for (const subagent of input.context.subagents.values()) {
            if (!isOrchestrationV2WorkActive(subagent.task.status)) continue;
            yield* emitSubagent({
              context: input.context,
              callId: subagent.callId,
              toolCall: subagent.toolCall,
              completed: true,
              status: input.status === "completed" ? "idle" : input.status,
            });
          }

          yield* completeReasoning(input.context);
          yield* completeAssistant(input.context);

          // The turn's billed totals count every step; only the checkpoint knows the context fill.
          const contextUsage = yield* (
            input.context.session.readContextUsage ?? Effect.undefined
          ).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.cursor-context-usage-unavailable", {
                providerTurnId: input.context.providerTurnId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          );

          // Cursor only keeps a run in conversation history once it saves its first checkpoint.
          const promptDropped =
            (input.status === "failed" || input.status === "cancelled") &&
            !input.context.compacted &&
            input.context.prompt !== undefined &&
            !(yield* (
              input.context.session.runCheckpointed?.(input.context.run.runId) ??
              Effect.succeed(false)
            ).pipe(Effect.orElseSucceed(() => false)));

          const providerTurnInput: MutableProviderTurnPayloadInput = {
            context: input.context,
            status: input.status,
            completedAt,
          };

          if (promptDropped) providerTurnInput.promptDropped = true;

          if (contextUsage !== undefined) {
            providerTurnInput.tokenUsage = {
              usedTokens: contextUsage.usedTokens,
              maxTokens: contextUsage.maxTokens,
              updatedAt: DateTime.formatIso(completedAt),
            };
          }

          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CursorAgentSdk.CURSOR_PROVIDER,
            providerTurn: providerTurnPayload(providerTurnInput),
          });
          yield* emitProviderThread({
            ...input.context.input.providerThread,
            providerSessionId: session.id,
            status: "active",
            firstRunOrdinal:
              input.context.input.providerThread.firstRunOrdinal ?? input.context.input.runOrdinal,
            lastRunOrdinal: input.context.input.runOrdinal,
            updatedAt: completedAt,
          });
          const threadDisposition = input.threadDisposition ?? "reusable";
          yield* emitProviderEvent(
            input.status === "failed"
              ? promptDropped
                ? {
                    type: "turn.terminal",
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    providerThreadId: input.context.input.providerThread.id,
                    providerTurnId: input.context.providerTurnId,
                    runOrdinal: input.context.input.runOrdinal,
                    failureItemOrdinal: yield* resolveItemOrdinal(
                      input.context,
                      `terminal-failure:${input.context.providerTurnId}`,
                    ),
                    status: input.status,
                    failure: input.failure ?? makeProviderFailure({ class: "provider_error" }),
                    threadDisposition,
                    promptDropped: true as const,
                  }
                : {
                    type: "turn.terminal",
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    providerThreadId: input.context.input.providerThread.id,
                    providerTurnId: input.context.providerTurnId,
                    runOrdinal: input.context.input.runOrdinal,
                    failureItemOrdinal: yield* resolveItemOrdinal(
                      input.context,
                      `terminal-failure:${input.context.providerTurnId}`,
                    ),
                    status: input.status,
                    failure: input.failure ?? makeProviderFailure({ class: "provider_error" }),
                    threadDisposition,
                  }
              : promptDropped
                ? {
                    type: "turn.terminal",
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    providerThreadId: input.context.input.providerThread.id,
                    providerTurnId: input.context.providerTurnId,
                    runOrdinal: input.context.input.runOrdinal,
                    status: input.status,
                    failure: null,
                    threadDisposition,
                    promptDropped: true as const,
                  }
                : {
                    type: "turn.terminal",
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    providerThreadId: input.context.input.providerThread.id,
                    providerTurnId: input.context.providerTurnId,
                    runOrdinal: input.context.input.runOrdinal,
                    status: input.status,
                    failure: null,
                    threadDisposition,
                  },
          );

          if (input.context.runtimeInstructions !== undefined) {
            const deliveredRuntime =
              input.status === "completed" && !input.context.compacted
                ? input.context.runtimeInstructions
                : undefined;

            yield* Ref.update(told, (current) =>
              current?.agent === input.context.run.agentId
                ? { ...current, runtime: deliveredRuntime }
                : current,
            );
          }

          if (input.status === "interrupted" && input.context.prompt !== undefined) {
            yield* Ref.set(interruptedPrompt, {
              agent: input.context.run.agentId,
              runId: input.context.run.runId,
              text: input.context.prompt,
              message: input.context.message,
              runtimeInstructions: input.context.compacted
                ? undefined
                : input.context.runtimeInstructions,
            });
          }

          yield* Ref.update(activeTurn, (current) =>
            current?.providerTurnId === input.context.providerTurnId ? null : current,
          );
          yield* reportAgentGone;
          yield* Deferred.succeed(input.context.completed, undefined);
        });

        const isResumeFailureAfterTurnEnded = (context: ActiveCursorTurn, result: RunResult) =>
          context.turnEnded &&
          result.status === "error" &&
          CURSOR_POST_TURN_RETRY_ERRORS.has(result.error?.message ?? "");

        const terminalStatus = (
          context: ActiveCursorTurn,
          result: RunResult,
        ): Extract<
          OrchestrationV2ProviderTurn["status"],
          "completed" | "interrupted" | "failed" | "cancelled"
        > => {
          if (context.interrupted) {
            return "interrupted";
          }

          switch (result.status) {
            case "finished":
              return "completed";
            case "cancelled":
              return "cancelled";
            case "error":
              return isResumeFailureAfterTurnEnded(context, result) ? "completed" : "failed";
          }
        };

        const resolveWorkspaceMcpServers = (
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
        ) => {
          const { cwd } = runtimePolicy;

          return cwd === null
            ? Effect.succeed({})
            : cursorWorkspaceMcpServers(cwd, adapterOptions.environment, {
                includeProject: cursorLoadsProjectConfig(runtimePolicy, platform),
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                // Unreadable Cursor state leaves startup to the SDK rather than failing the turn.
                Effect.catch((cause) =>
                  Effect.logWarning("orchestration-v2.cursor-workspace-mcp-unresolved", {
                    cwd,
                    cause,
                  }).pipe(Effect.as({})),
                ),
              );
        };

        const openAgent = Effect.fnUntraced(function* (openInput: {
          readonly operation: "create" | "resume";
          readonly threadId: ThreadId;
          readonly modelSelection: ModelSelection;
          readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
          readonly agentId?: string;
          readonly storeCwd?: string | undefined;
          readonly reportLaunch?: boolean;
        }) {
          const existing = yield* Ref.get(liveAgent);
          const cwd = openInput.runtimePolicy.cwd ?? process.cwd();

          const storeCwd =
            openInput.storeCwd ??
            (openInput.operation === "resume"
              ? existing !== null && existing.nativeThreadId === openInput.agentId
                ? existing.storeCwd
                : input.resumeFromSession?.cwd
              : undefined) ??
            cwd;

          if (
            existing !== null &&
            openInput.operation === "resume" &&
            existing.nativeThreadId === openInput.agentId &&
            existing.session.isAlive?.() !== false
          ) {
            return existing;
          }

          if (existing !== null) {
            yield* existing.session.close.pipe(Effect.ignore);
            yield* Ref.set(liveAgent, null);
          }

          const agentOptionsInput = {
            modelSelection: openInput.modelSelection,
            models: adapterOptions.getModels?.() ?? [],
            sdkModels: adapterOptions.getSdkModels?.() ?? [],
            runtimePolicy: openInput.runtimePolicy,
            platform,
            threadId: openInput.threadId,
          };

          const options = makeCursorAgentOptions(
            apiKey === undefined ? agentOptionsInput : { ...agentOptionsInput, apiKey },
          );

          if (
            platform === "win32" &&
            openInput.runtimePolicy.sandboxPolicy === undefined &&
            openInput.runtimePolicy.runtimeMode !== "full-access" &&
            options.local?.sandboxOptions?.enabled === false &&
            !(yield* Ref.getAndSet(warnedUnsupportedSandbox, true))
          ) {
            yield* Effect.logWarning(
              "Grok Build cannot sandbox the filesystem on Windows; this thread runs without filesystem isolation.",
            );
          }

          if (openInput.reportLaunch === true) {
            yield* emitStartupPhase("launch");
          }

          const sdkSession = yield* runner
            .open(
              openInput.agentId === undefined
                ? {
                    operation: openInput.operation,
                    storeCwd,
                    options,
                    threadId: openInput.threadId,
                    providerSessionId: input.providerSessionId,
                  }
                : {
                    operation: openInput.operation,
                    agentId: openInput.agentId,
                    storeCwd,
                    options,
                    threadId: openInput.threadId,
                    providerSessionId: input.providerSessionId,
                  },
            )
            .pipe(
              Effect.mapError(classifyCursorModelRejection(openInput.modelSelection)),
              Effect.onError(() => emitStartupPhase(undefined)),
            );

          const next = {
            nativeThreadId: sdkSession.agentId,
            storeCwd,
            session: sdkSession,
          } satisfies CursorLiveAgent;

          yield* Ref.set(liveAgent, next);

          if (sdkSession.ended !== undefined) {
            yield* sdkSession.ended.pipe(
              Effect.andThen(reportAgentGone),
              Effect.forkIn(sessionScope),
            );
          }

          return next;
        });

        let cursorSkills: ReadonlyMap<string, ServerProviderSkill> | undefined;

        const resolveCursorSkillText = Effect.fn("CursorAdapterV2.resolveCursorSkillText")(
          function* (
            rawText: string,
            cwd: string | undefined,
            disabledSkills: ReadonlyArray<string> | undefined,
          ) {
            if (
              cursorSkills === undefined &&
              (hasCursorSkillMention(rawText) || cursorSlashSkillNames(rawText).size > 0)
            ) {
              const skills = yield* discoverCursorSkills(cwd, adapterOptions.environment).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              );

              cursorSkills = new Map(
                skills
                  .filter((skill) => skill.enabled && skill.userInvocable !== false)
                  .map((skill) => [skill.name, skill]),
              );
            }

            if (cursorSkills === undefined) return rawText;
            const disabled = new Set(disabledSkills);

            // Settings change between turns, so the cached catalog is filtered per turn.
            const skillsByName = new Map([...cursorSkills].filter(([name]) => !disabled.has(name)));
            const text = rewriteCursorSkillMentions(rawText, new Set(skillsByName.keys()));

            const invoked = yield* Effect.forEach(cursorSlashSkillNames(text), (name) => {
              const skill = skillsByName.get(name);

              return skill?.userInvocationOnly === true
                ? fileSystem.readFileString(skill.path).pipe(
                    Effect.map((contents) => [{ name, contents }]),
                    Effect.orElseSucceed(() => []),
                  )
                : Effect.succeed([]);
            });

            return appendCursorInvokedSkills(text, invoked.flat());
          },
        );

        const resolveUserMessage = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
          mcpServers: Record<string, McpServerConfig> | undefined,
          hasDeviceTools: boolean,
          delivered: {
            readonly orchestration: boolean;
            readonly device: boolean;
            readonly backgroundWait: boolean;
            readonly runtime: string | undefined;
          },
          interrupted: string | undefined,
        ) {
          const rawText = turnInput.message.text;

          if (rawText.trim() === "/compress" && turnInput.message.attachments.length === 0) {
            return { message: "/compress", prompt: undefined, runtimeInstructions: undefined };
          }

          const newText = t3OrchestrationPrompt({
            prompt: yield* providerMessageTextWithAttachmentPaths({
              text: yield* resolveCursorSkillText(
                rawText,
                turnInput.runtimePolicy.cwd ?? undefined,
                turnInput.runtimePolicy.disabledSkills,
              ),
              attachments: turnInput.message.attachments,
              resolveAttachmentPath: host.resolveAttachmentPath,
              resolveExtractedTextPath: host.resolveExtractedTextPath,
            }),
            hasT3Mcp: mcpServers !== undefined,
            hasDeviceTools,
            orchestrationDelivered: delivered.orchestration,
            deviceInstructionsDelivered: delivered.device,
            providerInstructions: CURSOR_BACKGROUND_WAIT_INSTRUCTIONS,
            providerInstructionsDelivered: delivered.backgroundWait,
          });

          const userText =
            interrupted === undefined
              ? newText
              : `Your previous turn was interrupted and is missing from your history. Some of its work may already be done. Its request was:\n\n${interrupted}\n\nThe new message, which may continue or change that request:\n\n${newText}`;

          const images = yield* Effect.forEach(
            turnInput.message.attachments.filter(isProviderNativeImageAttachment),
            (attachment: ChatAttachment) =>
              Effect.gen(function* () {
                const path = host.resolveAttachmentPath(attachment);

                if (path === null) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    detail: `Invalid attachment id '${attachment.id}'.`,
                  });
                }

                const bytes = yield* fileSystem.readFile(path).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CursorAgentSdk.CURSOR_PROVIDER,
                        detail: `Failed to read attachment '${attachment.id}'.`,
                        reason: "attachment_unreadable",
                        payload: cause,
                      }),
                  ),
                );

                return {
                  data: Buffer.from(bytes).toString("base64"),
                  mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
                };
              }),
            { concurrency: 1 },
          );

          if (userText.length === 0 && images.length === 0) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              detail: "Grok Build turn requires non-empty text or attachments.",
            });
          }

          const runtimeInstructions = buildRuntimeInstructions({
            agentFeedback: mcpServers === undefined ? "off" : (turnInput.agentFeedback ?? "off"),
            harness: "Cursor",
            model: turnInput.modelSelection.model,
            runtimePolicy: turnInput.runtimePolicy,
          });

          // Resend only on a new/compacted/rewound conversation or when the instructions change.
          const sendRuntimeInstructions = delivered.runtime !== runtimeInstructions;

          const text = sendRuntimeInstructions
            ? userText.length === 0
              ? runtimeInstructions
              : `${userText}\n\n${runtimeInstructions}`
            : userText;

          return {
            message: images.length === 0 ? text : ({ text, images } satisfies SDKUserMessage),
            prompt: userText,
            runtimeInstructions: sendRuntimeInstructions ? runtimeInstructions : undefined,
          };
        });

        const startTurn = Effect.fn("CursorAdapterV2.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
            const current = yield* Ref.get(activeTurn);

            if (current !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                detail: `Grok Build provider turn ${current.providerTurnId} is still active.`,
                reason: "previous_turn_active",
              });
            }

            const agentId = nativeThreadId(turnInput.providerThread);

            const agent = yield* openAgent({
              operation: "resume",
              agentId,
              storeCwd: turnInput.providerThread.nativeMetadata?.cursorStoreCwd,
              threadId: turnInput.threadId,
              modelSelection: turnInput.modelSelection,
              runtimePolicy: turnInput.runtimePolicy,
              reportLaunch: true,
            });

            const mcpSession = yield* mcpSessions.read(turnInput.threadId);
            const known = yield* Ref.get(told);

            // A conversation this process has not sent to was told on its first run.
            const delivered =
              known?.agent === agent.nativeThreadId
                ? known
                : {
                    orchestration: turnInput.nativeThreadHasTurns ?? turnInput.runOrdinal > 1,
                    device: false,
                    backgroundWait: false,
                    runtime: undefined,
                  };

            const interrupted = yield* Ref.get(interruptedPrompt);

            const runCheckpointed = (runId?: string) =>
              agent.session.runCheckpointed?.(runId) ?? Effect.succeed(false);

            const dropped =
              interrupted?.agent === agent.nativeThreadId &&
              !(yield* runCheckpointed(interrupted.runId))
                ? interrupted
                : undefined;

            // Cursor's ResumeAction continues from the latest checkpoint, which only holds a stopped
            // request once that run checkpointed; an earlier stop replays the request it dropped.
            const resume =
              turnInput.resume !== true
                ? undefined
                : dropped !== undefined
                  ? ("replay" as const)
                  : interrupted?.agent === agent.nativeThreadId ||
                      (yield* Ref.get(resumedAgent)) === agent.nativeThreadId ||
                      (yield* runCheckpointed())
                    ? ("native" as const)
                    : undefined;

            if (turnInput.resume === true && resume === undefined) {
              return yield* new ProviderAdapter.ProviderResumeUnsupportedError({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                providerThreadId: turnInput.providerThread.id,
              });
            }

            type DeltaDeliveryState = Data.TaggedEnum<{
              readonly Buffering: { readonly queue: Array<InteractionUpdate> };
              readonly Draining: {
                readonly context: ActiveCursorTurn;
                readonly queue: Array<InteractionUpdate>;
              };
              readonly Live: { readonly context: ActiveCursorTurn };
            }>;

            const DeltaDeliveryState = Data.taggedEnum<DeltaDeliveryState>();
            let deltaDelivery: DeltaDeliveryState = DeltaDeliveryState.Buffering({ queue: [] });
            let starting = true;

            // The message depends on which servers run, so a retry without blocked servers rebuilds it.
            const sendWithout = Effect.fnUntraced(function* (blocked: ReadonlySet<string>) {
              const mcpServers = blocked.has(T3_MCP_SERVER)
                ? undefined
                : cursorMcpServers(mcpSession);

              const hasDeviceTools =
                mcpServers !== undefined && mcpSession?.capabilities?.has("device") === true;

              // A replay resends the stopped request as written, T3 instructions included.
              let message: string | SDKUserMessage;
              let prompt: string | undefined;
              let runtimeInstructions: string | undefined;

              if (resume === "native") {
                message = "";
                prompt = undefined;
                runtimeInstructions =
                  interrupted?.agent === agent.nativeThreadId
                    ? interrupted.runtimeInstructions
                    : undefined;
              } else if (resume === "replay") {
                message = dropped!.message;
                prompt = dropped!.text;
                runtimeInstructions = dropped!.runtimeInstructions;
              } else {
                ({ message, prompt, runtimeInstructions } = yield* resolveUserMessage(
                  turnInput,
                  mcpServers,
                  hasDeviceTools,
                  delivered,
                  dropped?.text,
                ));
              }

              const compacted = resume === undefined && prompt === undefined;

              // Every inline server goes only here, read again each turn: Cursor checks an agent's own
              // servers against team MCP policy on every run, even when a send replaces them.
              const turnMcpServers = Object.fromEntries(
                Object.entries<McpServerConfig>({
                  ...(yield* resolveWorkspaceMcpServers(turnInput.runtimePolicy)),
                  ...mcpServers,
                }).filter(([name]) => !blocked.has(name)),
              );

              const sdkRun = yield* agent.session
                .send({
                  message,
                  summarize: compacted,
                  resume: resume === "native",
                  options:
                    Object.keys(turnMcpServers).length === 0
                      ? {
                          model: cursorSdkModelSelection(
                            turnInput.modelSelection,
                            adapterOptions.getModels?.() ?? [],
                            adapterOptions.getSdkModels?.() ?? [],
                          ),
                          mode:
                            turnInput.runtimePolicy.interactionMode === "plan" ? "plan" : "agent",
                        }
                      : {
                          model: cursorSdkModelSelection(
                            turnInput.modelSelection,
                            adapterOptions.getModels?.() ?? [],
                            adapterOptions.getSdkModels?.() ?? [],
                          ),
                          mode:
                            turnInput.runtimePolicy.interactionMode === "plan" ? "plan" : "agent",
                          mcpServers: turnMcpServers,
                        },
                  onDelta: (update) =>
                    Effect.suspend(() =>
                      DeltaDeliveryState.$match(deltaDelivery, {
                        Buffering: ({ queue }) => {
                          queue.push(update);

                          return Effect.void;
                        },
                        Draining: ({ queue }) => {
                          queue.push(update);

                          return Effect.void;
                        },
                        Live: ({ context }) => handleInteractionUpdate(context, update),
                      }),
                    ),
                  onBackgroundShell: (shell) => onBackgroundShell(turnInput, shell),
                  onStartupPhase: (phase) => (starting ? emitStartupPhase(phase) : Effect.void),
                })
                .pipe(Effect.mapError(classifyCursorModelRejection(turnInput.modelSelection)));

              return {
                sdkRun,
                mcpServers,
                hasDeviceTools,
                message,
                prompt,
                runtimeInstructions,
                compacted,
              };
            });

            // The SDK names every blocked server at once, so one retry without them is enough.
            let noticeServers: ReadonlyArray<string> = [];
            const skipped = yield* Ref.get(blockedMcpServers);

            const {
              sdkRun,
              mcpServers,
              hasDeviceTools,
              message,
              prompt,
              runtimeInstructions,
              compacted,
            } = yield* sendWithout(skipped).pipe(
              Effect.catch((error) => {
                const servers = CursorAgentSdk.blockedInlineMcpServers(error);

                if (servers.length === 0) return Effect.fail(error);
                const blocked = new Set([...skipped, ...servers]);

                return Effect.logWarning("orchestration-v2.cursor-mcp-servers-blocked", {
                  providerSessionId: input.providerSessionId,
                  servers,
                }).pipe(
                  Effect.andThen(sendWithout(blocked)),
                  // Kept only once a turn starts without them, so a failed retry still warns next time.
                  Effect.tap(() =>
                    Ref.set(blockedMcpServers, blocked).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          noticeServers = servers;
                        }),
                      ),
                    ),
                  ),
                );
              }),
              Effect.ensuring(
                Effect.suspend(() => {
                  starting = false;

                  return emitStartupPhase(undefined);
                }),
              ),
            );

            // A resume sends no new instructions, and a native one still continues the stopped request.
            if (resume === undefined) {
              yield* Ref.set(told, {
                agent: agent.nativeThreadId,
                orchestration: !compacted && (delivered.orchestration || mcpServers !== undefined),
                device: !compacted && hasDeviceTools,
                backgroundWait:
                  !compacted && (delivered.backgroundWait || mcpServers !== undefined),
                runtime: compacted ? undefined : delivered.runtime,
              });
            }

            if (!compacted && resume !== "native") {
              yield* Ref.set(interruptedPrompt, null);
            }

            if (!compacted) {
              yield* Ref.set(resumedAgent, resume === "native" ? agent.nativeThreadId : null);
            }

            const startedAt = yield* DateTime.now;
            const completed = yield* Deferred.make<void, never>();

            const providerTurnId = idAllocator.derive.providerTurn({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              nativeTurnId: sdkRun.runId,
            });

            const context: ActiveCursorTurn = {
              input: turnInput,
              run: sdkRun,
              providerTurnId,
              startedAt,
              completed,
              itemOrdinals: new Map(),
              tools: new Map(),
              subagents: new Map(),
              assistant: {
                current: null,
                nextSegment: 0,
              },
              assistantReply: new CursorTransportFailure(),
              reasoning: {
                current: null,
                nextSegment: 0,
              },
              prompt,
              message,
              runtimeInstructions,
              compacted,
              interrupted: false,
              finalized: false,
              turnEnded: false,
              session: agent.session,
              usage: undefined,
            };

            yield* Ref.set(activeTurn, context);
            latestRunId = turnInput.runId;
            yield* emitProviderEvent({
              type: "provider_turn.updated",
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              providerTurn: providerTurnPayload({
                context,
                status: "running",
                completedAt: null,
              }),
            });
            yield* emitProviderThread({
              ...turnInput.providerThread,
              providerSessionId: session.id,
              status: "active",
              updatedAt: startedAt,
            });

            if (noticeServers.length > 0) {
              yield* emitNotice(context, cursorBlockedMcpServersNotice(noticeServers));
            }

            if (DeltaDeliveryState.$is("Buffering")(deltaDelivery)) {
              const queue = deltaDelivery.queue;
              deltaDelivery = DeltaDeliveryState.Draining({ context, queue });

              while (queue.length > 0) {
                const update = queue.shift()!;
                yield* handleInteractionUpdate(context, update);
              }

              deltaDelivery = DeltaDeliveryState.Live({ context });
            }

            yield* sdkRun.wait.pipe(
              Effect.flatMap((result) =>
                Effect.gen(function* () {
                  if (
                    context.assistant.nextSegment === 0 &&
                    // A summarize run's result is the summary, not an answer.
                    !compacted &&
                    // Text from a resume that made no progress is not the turn's answer.
                    !isResumeFailureAfterTurnEnded(context, result) &&
                    result.result !== undefined &&
                    result.result.length > 0
                  ) {
                    context.assistantReply.push(result.result);
                    yield* appendTextSegment({
                      context,
                      stream: context.assistant,
                      kind: "assistant",
                      text: result.result,
                    });
                  }

                  if (isResumeFailureAfterTurnEnded(context, result)) {
                    yield* Effect.logWarning(
                      "orchestration-v2.cursor-resume-failed-after-turn-ended",
                      {
                        providerSessionId: input.providerSessionId,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId,
                      },
                    );
                  }

                  const transportFailure = context.assistantReply.failure;

                  const status =
                    transportFailure === undefined ? terminalStatus(context, result) : "failed";

                  if (status === "failed") {
                    yield* finalizeTurn({
                      context,
                      status,
                      failure:
                        transportFailure === undefined
                          ? makeProviderFailure({
                              cause: result.error,
                              // makeProviderFailure never reads a cause's own text.
                              message: result.error?.message,
                              class: CursorAgentSdk.isCursorUsageLimitError(result.error)
                                ? "usage_limit"
                                : "provider_error",
                            })
                          : makeProviderFailure({
                              message: transportFailure,
                              class: "transport_error",
                            }),
                    });
                  } else {
                    yield* finalizeTurn({ context, status });
                  }
                }),
              ),
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  yield* finalizeTurn(
                    context.interrupted
                      ? { context, status: "interrupted" }
                      : {
                          context,
                          status: "failed",
                          failure: makeProviderFailure({
                            cause,
                            message: CursorAgentSdk.isCursorAgentSdkRunnerError(cause)
                              ? CursorAgentSdk.cursorSdkFailureMessage(cause)
                              : undefined,
                            class: CursorAgentSdk.isCursorUsageLimitError(cause)
                              ? "usage_limit"
                              : "transport_error",
                          }),
                        },
                  );

                  yield* Effect.logWarning("orchestration-v2.cursor-run-failed", {
                    providerSessionId: input.providerSessionId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    cause,
                  });
                }),
              ),
              Effect.forkIn(sessionScope),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.ensuring(Effect.suspend(() => emitStartupPhase(undefined))),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        );

        const closeSession = Effect.fnUntraced(function* () {
          yield* stopBackgroundShells();
          const existing = yield* Ref.get(liveAgent);

          if (existing !== null) {
            yield* existing.session.close.pipe(Effect.ignore);
            yield* Ref.set(liveAgent, null);
          }

          yield* runner.assertComplete.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.cursor-runner-incomplete", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        });

        yield* Effect.addFinalizer(() => closeSession());

        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: CursorAgentSdk.CURSOR_PROVIDER,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            const phase = startupPhase ?? (nextTurnLaunches() ? "launch" : undefined);

            return phase === undefined ? session : { ...session, startupPhase: phase };
          },
          getModelContextWindow: (selection) =>
            selection.instanceId === adapterOptions.instanceId
              ? cursorContextWindowTokens(selection, adapterOptions.getModels?.() ?? [])
              : undefined,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          // closeSession stops every shell, so idle release must wait while any still runs.
          backgroundTasksEndWithProcess: true,
          hasPendingBackgroundWork: Effect.sync(() => backgroundShells.size > 0),
          hasPendingBackgroundWorkForThread: (providerThread) =>
            Effect.sync(() =>
              [...backgroundShells.values()].some(
                (shell) => shell.providerThreadId === providerThread.id,
              ),
            ),
          ensureThread: Effect.fn("CursorAdapterV2.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) {
              const opened = yield* openAgent({
                operation: "create",
                threadId: threadInput.threadId,
                modelSelection: threadInput.modelSelection,
                runtimePolicy: threadInput.runtimePolicy,
                reportLaunch: true,
              });

              const now = yield* DateTime.now;

              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: threadInput.threadId,
                providerSessionId: input.providerSessionId,
                nativeThreadId: opened.nativeThreadId,
                storeCwd: opened.storeCwd,
                now,
              });
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("CursorAdapterV2.resumeThread")(
            function* (threadInput: { readonly providerThread: OrchestrationV2ProviderThread }) {
              const agentId = nativeThreadId(threadInput.providerThread);

              const opened = yield* openAgent({
                operation: "resume",
                agentId,
                storeCwd: threadInput.providerThread.nativeMetadata?.cursorStoreCwd,
                threadId: threadInput.providerThread.appThreadId ?? input.threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
                reportLaunch: true,
              });

              const now = yield* DateTime.now;

              return {
                ...threadInput.providerThread,
                nativeMetadata: {
                  ...threadInput.providerThread.nativeMetadata,
                  cursorStoreCwd: opened.storeCwd,
                },
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                updatedAt: now,
              };
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          nativeTurnKept: Effect.fn("CursorAdapterV2.nativeTurnKept")(
            function* (keptInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly nativeTurnId: string;
            }) {
              // This session still holds the stopped request and replays it on the next turn itself.
              const interrupted = yield* Ref.get(interruptedPrompt);

              if (
                interrupted?.runId === keptInput.nativeTurnId &&
                interrupted.agent === nativeThreadId(keptInput.providerThread)
              )
                return true;

              const agent = yield* openAgent({
                operation: "resume",
                agentId: nativeThreadId(keptInput.providerThread),
                storeCwd: keptInput.providerThread.nativeMetadata?.cursorStoreCwd,
                threadId: keptInput.providerThread.appThreadId ?? input.threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              });

              if (agent.session.runCheckpointed === undefined) return true;

              return yield* agent.session.runCheckpointed(keptInput.nativeTurnId);
            },
            (effect, keptInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerThreadId: keptInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          startTurn,
          resumeTurn: (input) => startTurn(ProviderAdapter.resumeTurnInput(input)),
          compactThread: (turnInput) =>
            startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compress" },
            }),
          steerTurn: Effect.fn("CursorAdapterV2.steerTurn")(
            function* (turnInput: ProviderAdapter.ProviderAdapterV2SteerInput) {
              const context = yield* Ref.get(activeTurn);

              if (
                context === null ||
                context.finalized ||
                context.providerTurnId !== turnInput.providerTurnId
              ) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: `Grok Build provider turn ${turnInput.providerTurnId} is not active.`,
                });
              }

              // The live run already has the runtime instructions from startTurn.
              const text = yield* providerMessageTextWithAttachmentPaths({
                text: yield* resolveCursorSkillText(
                  turnInput.message.text,
                  context.input.runtimePolicy.cwd ?? undefined,
                  context.input.runtimePolicy.disabledSkills,
                ),
                attachments: turnInput.message.attachments,
                resolveAttachmentPath: host.resolveAttachmentPath,
                resolveExtractedTextPath: host.resolveExtractedTextPath,
              });

              if (text.trim().length === 0) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: "Grok Build steer requires non-empty text.",
                });
              }

              const outcome =
                context.run.steer === undefined
                  ? "revert_to_followup"
                  : yield* context.run.steer(text);

              if (outcome === "complete_delivered") {
                return;
              }

              if (context.interrupted) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: "Grok Build steer was interrupted before the run could take it.",
                });
              }

              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId: turnInput.providerTurnId,
              });
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  Predicate.isTagged(cause, "ProviderAdapterSteerDeclinedError")
                    ? cause
                    : new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver: CursorAgentSdk.CURSOR_PROVIDER,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          awaitBackgroundTasks: Effect.fn("CursorAdapterV2.awaitBackgroundTasks")(function* ({
            providerThread,
            taskIds,
            awaited,
          }) {
            // Cursor shows the agent a shell's id and its pid; either names it.
            const matched = [...new Set(taskIds)].filter((taskId) => {
              const shell =
                backgroundShells.get(taskId) ??
                [...backgroundShells.values()].find(
                  (shell) => shell.pid !== undefined && String(shell.pid) === taskId,
                );

              if (shell?.providerThreadId !== providerThread.id) return false;
              shell.awaited = awaited;

              return true;
            });

            if (matched.length > 0) yield* publishBackgroundShells(providerThread.id);

            return { matched };
          }),
          stopTask: ({ providerThread, taskId }) =>
            Effect.sync(() => {
              const shell = backgroundShells.get(taskId);

              if (shell?.providerThreadId === providerThread.id) shell.stop();
            }),
          interruptTurn: Effect.fn("CursorAdapterV2.interruptTurn")(
            function* (turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
              const context = yield* Ref.get(activeTurn);

              // A user Stop ends what the agent left running too; a steer leaves it alone.
              if (turnInput.requestRuntimeRestart === true) {
                if (latestRunId !== undefined) stoppedRuns.add(latestRunId);
                yield* stopBackgroundShells(turnInput.providerThread.id);
              }

              if (context === null && turnInput.requestRuntimeRestart === true) return;

              if (context?.providerTurnId !== turnInput.providerTurnId) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: `Grok Build provider turn ${turnInput.providerTurnId} is not active.`,
                });
              }

              const previouslyInterrupted = context.interrupted;
              context.interrupted = true;
              yield* context.run.cancel.pipe(
                Effect.onError(() =>
                  Effect.sync(() => {
                    if (!previouslyInterrupted && !context.finalized) {
                      context.interrupted = false;
                    }
                  }),
                ),
              );

              const stopped = yield* Deferred.await(context.completed).pipe(
                Effect.timeoutOption("10 seconds"),
              );

              if (Option.isSome(stopped)) {
                return;
              }

              yield* Effect.logWarning("orchestration-v2.cursor-interrupt-timeout", {
                providerSessionId: input.providerSessionId,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId: turnInput.providerTurnId,
              });
              yield* finalizeTurn({ context, status: "interrupted" });
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterInterruptError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
                ),
              ),
          ),
          respondToRuntimeRequest: (requestInput) =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                requestId: requestInput.requestId,
                cause: new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: "Cursor Agent SDK does not expose interactive approval requests.",
                }),
              }),
            ),
          readThreadSnapshot: Effect.fn("CursorAdapterV2.readThreadSnapshot")(
            function* (snapshotInput) {
              const requestedAgentId = nativeThreadId(snapshotInput.providerThread);

              const agent = yield* openAgent({
                operation: "resume",
                agentId: requestedAgentId,
                storeCwd: snapshotInput.providerThread.nativeMetadata?.cursorStoreCwd,
                threadId: snapshotInput.providerThread.appThreadId ?? input.threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              });

              const messages = yield* agent.session.listMessages;
              const now = yield* DateTime.now;
              const threadId = snapshotInput.providerThread.appThreadId ?? input.threadId;

              const projectedMessages: Array<OrchestrationV2ConversationMessage> = messages.flatMap(
                (message) => {
                  const text = textFromAgentMessage(message);

                  if (text.length === 0) {
                    return [];
                  }

                  return [
                    {
                      createdBy: message.type === "user" ? "user" : "agent",
                      creationSource: "provider",
                      id: idAllocator.derive.messageFromProviderItem({
                        driver: CursorAgentSdk.CURSOR_PROVIDER,
                        nativeItemId: message.uuid,
                      }),
                      threadId,
                      runId: null,
                      nodeId: null,
                      role: message.type,
                      text,
                      attachments: [],
                      streaming: false,
                      createdAt: now,
                      updatedAt: now,
                    },
                  ];
                },
              );

              return {
                providerThread: {
                  ...snapshotInput.providerThread,
                  providerSessionId: input.providerSessionId,
                  status: "idle" as const,
                  updatedAt: now,
                },
                messages: projectedMessages,
                runtimeRequests: [],
                providerPayload: {
                  agentId: requestedAgentId,
                  messages,
                },
              };
            },
            (effect, snapshotInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerThreadId: snapshotInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: Effect.fn("CursorAdapterV2.rollbackThread")(
            function* (rollbackInput: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) {
              const current = yield* Ref.get(activeTurn);

              if (current !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CursorAgentSdk.CURSOR_PROVIDER,
                  detail: `Cannot roll back Grok Build provider thread ${rollbackInput.providerThread.id} while turn ${current.providerTurnId} is active.`,
                });
              }

              const threadId = rollbackInput.providerThread.appThreadId ?? input.threadId;
              const { target } = rollbackInput;

              // The kept turns may predate a compaction, so the instructions are sent again.
              const forgetConversation = (agent: string) =>
                Effect.all([
                  Ref.set(told, {
                    agent,
                    orchestration: false,
                    device: false,
                    backgroundWait: false,
                    runtime: undefined,
                  }),
                  Ref.set(interruptedPrompt, null),
                  Ref.set(resumedAgent, null),
                  // A shell the discarded runs left running must not wake the rewound thread.
                  stopBackgroundShells(rollbackInput.providerThread.id),
                ]);

              const now = yield* DateTime.now;

              if (target.type === "provider_turn") {
                const keptRunId = target.providerTurn.nativeTurnRef?.nativeId;

                if (keptRunId == null) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    detail: `Provider turn ${target.providerTurn.id} has no Grok Build run id.`,
                  });
                }

                const agent = yield* openAgent({
                  operation: "resume",
                  agentId: nativeThreadId(rollbackInput.providerThread),
                  storeCwd: rollbackInput.providerThread.nativeMetadata?.cursorStoreCwd,
                  threadId,
                  modelSelection: input.modelSelection,
                  runtimePolicy: input.runtimePolicy,
                });

                if (agent.session.rewindAfterRun === undefined) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    detail: "This Cursor SDK session cannot rewind its conversation.",
                  });
                }

                yield* agent.session.rewindAfterRun(keptRunId);
                yield* forgetConversation(agent.nativeThreadId);
                yield* agent.session.close.pipe(Effect.ignore);
                yield* Ref.set(liveAgent, null);

                return {
                  providerThread: {
                    ...rollbackInput.providerThread,
                    providerSessionId: input.providerSessionId,
                    status: "idle" as const,
                    updatedAt: now,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }

              // The first run starts without a checkpoint, so there is nothing to rewind onto.
              const opened = yield* openAgent({
                operation: "create",
                threadId,
                modelSelection: input.modelSelection,
                runtimePolicy: input.runtimePolicy,
              });

              yield* forgetConversation(opened.nativeThreadId);

              return {
                providerThread: {
                  ...rollbackInput.providerThread,
                  providerSessionId: input.providerSessionId,
                  nativeThreadRef: {
                    driver: CursorAgentSdk.CURSOR_PROVIDER,
                    nativeId: opened.nativeThreadId,
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef: null,
                  nativeMetadata: {
                    ...rollbackInput.providerThread.nativeMetadata,
                    cursorStoreCwd: opened.storeCwd,
                  },
                  status: "idle" as const,
                  updatedAt: now,
                },
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver: CursorAgentSdk.CURSOR_PROVIDER,
                      providerThreadId: rollbackInput.providerThread.id,
                      checkpointId: rollbackInput.target.checkpointId,
                      cause,
                    }),
                ),
              ),
          ),
          forkThread: (forkInput) =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterForkThreadError({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                providerThreadId: forkInput.sourceProviderThread.id,
                cause: "Cursor Agent SDK does not expose native agent forks.",
              }),
            ),
        };

        return runtime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CursorAgentSdk.CURSOR_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export type CursorAdapterV2DriverEnv =
  | CursorAgentSdk.CursorAgentSdkRunner
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;
