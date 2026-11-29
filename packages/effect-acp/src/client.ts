import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AcpError from "./errors.ts";
import * as AcpProtocol from "./protocol.ts";
import * as AcpRpcs from "./rpc.ts";
import * as AcpSchema from "./compat.ts";
import * as AcpSchemaV1 from "./_generated/schema-v1.gen.ts";
import * as AcpSchemaV2 from "./_generated/schema.gen.ts";
import { AGENT_METHODS, CLIENT_METHODS } from "./_generated/meta.gen.ts";
import {
  callRpc,
  decodeExtNotificationRegistration,
  decodeExtRequestRegistration,
  isolateNotificationHandler,
  runHandler,
} from "./_internal/shared.ts";
import { createChildStdio, createTerminationError } from "./_internal/stdio.ts";

const decodeElicitationRequest = Schema.decodeUnknownEffect(
  Schema.Union([AcpSchemaV2.CreateElicitationRequest, AcpSchemaV1.CreateElicitationRequest]),
);

const isNoticeUpdateHeader = Schema.is(Schema.Struct({ sessionUpdate: Schema.Literal("notice") }));

const decodeEnvVarAuthMethod = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("env_var"),
    vars: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        label: Schema.optionalKey(Schema.String),
      }),
    ),
    link: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

// ACP session notices postdate the pinned v1.21 and v2 alpha.3 schemas, so they arrive as unknown updates.
const decodeNoticeUpdate = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionUpdate: Schema.Literal("notice"),
    severity: Schema.String,
    title: Schema.NonEmptyString,
    description: Schema.optionalKey(Schema.NullOr(Schema.String)),
    _meta: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Json))),
  }),
);

export interface AcpClientOptions {
  readonly logIncoming?: boolean;
  readonly logOutgoing?: boolean;
  readonly logger?: (event: AcpProtocol.AcpProtocolLogEvent) => Effect.Effect<void, never>;
  readonly onIncomingRequest?: AcpProtocol.AcpPatchedProtocolOptions["onIncomingRequest"];
  readonly onTermination?: AcpProtocol.AcpPatchedProtocolOptions["onTermination"];
  readonly onOutgoingResponseFailure?: AcpProtocol.AcpPatchedProtocolOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: AcpProtocol.AcpPatchedProtocolOptions["onOutgoingResponse"];
  readonly onUndecodableNotification?: AcpProtocol.AcpPatchedProtocolOptions["onUndecodableNotification"];
  readonly transformStdout?: (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  ) => AcpProtocol.AcpStdio["stdin"];
  readonly transformSessionUpdate?: (
    notification: AcpSchema.SessionNotification,
  ) => AcpSchema.SessionNotification;
}

type AcpClientRaw = {
  /**
   * Inbound notifications. Unread ones are kept best-effort: the newest 32 whose
   * JSON lines fit in 16Mi characters, always including the latest. Ends with the
   * connection.
   */
  readonly notifications: Stream.Stream<AcpProtocol.AcpIncomingNotification>;
  readonly request: <Payload>(
    method: string,
    payload: Payload,
  ) => Effect.Effect<unknown, AcpError.AcpError>;
  readonly notify: <Payload>(
    method: string,
    payload: Payload,
  ) => Effect.Effect<void, AcpError.AcpError>;
};

export type AcpRequestHandler<Request, Response> = AcpProtocol.AcpRequestHandler<Request, Response>;

export class AcpClient extends Context.Service<
  AcpClient,
  {
    readonly raw: AcpClientRaw;
    readonly agent: {
      readonly initialize: (
        payload: AcpSchema.InitializeRequest,
      ) => Effect.Effect<AcpSchema.InitializeResponse, AcpError.AcpError>;
      readonly authenticate: (
        payload: AcpSchema.AuthenticateRequest,
      ) => Effect.Effect<AcpSchema.AuthenticateResponse, AcpError.AcpError>;
      readonly logout: (
        payload: AcpSchema.LogoutRequest,
      ) => Effect.Effect<AcpSchema.LogoutResponse, AcpError.AcpError>;
      readonly createSession: (
        payload: AcpSchema.NewSessionRequest,
      ) => Effect.Effect<AcpSchema.NewSessionResponse, AcpError.AcpError>;
      /**
       * This compatibility name maps to ACP v2's `session/resume`; v2 removed
       * `session/load` and expresses replay with `replayFrom`.
       */
      readonly loadSession: (
        payload: AcpSchema.LoadSessionRequest,
      ) => Effect.Effect<AcpSchema.LoadSessionResponse, AcpError.AcpError>;
      readonly listSessions: (
        payload: AcpSchema.ListSessionsRequest,
      ) => Effect.Effect<AcpSchema.ListSessionsResponse, AcpError.AcpError>;
      readonly forkSession: (
        payload: AcpSchema.ForkSessionRequest,
      ) => Effect.Effect<AcpSchema.ForkSessionResponse, AcpError.AcpError>;
      readonly resumeSession: (
        payload: AcpSchema.ResumeSessionRequest,
      ) => Effect.Effect<AcpSchema.ResumeSessionResponse, AcpError.AcpError>;
      readonly closeSession: (
        payload: AcpSchema.CloseSessionRequest,
      ) => Effect.Effect<AcpSchema.CloseSessionResponse, AcpError.AcpError>;
      readonly deleteSession: (
        payload: AcpSchema.DeleteSessionRequest,
      ) => Effect.Effect<AcpSchema.DeleteSessionResponse, AcpError.AcpError>;
      readonly listProviders: (
        payload: AcpSchema.ListProvidersRequest,
      ) => Effect.Effect<AcpSchema.ListProvidersResponse, AcpError.AcpError>;
      readonly setProvider: (
        payload: AcpSchema.SetProviderRequest,
      ) => Effect.Effect<AcpSchema.SetProviderResponse, AcpError.AcpError>;
      readonly disableProvider: (
        payload: AcpSchema.DisableProviderRequest,
      ) => Effect.Effect<AcpSchema.DisableProviderResponse, AcpError.AcpError>;
      readonly setSessionModel: (
        payload: AcpSchema.SetSessionModelRequest,
      ) => Effect.Effect<AcpSchema.SetSessionModelResponse, AcpError.AcpError>;
      /**
       * Selects a session mode on ACP v1 agents, which predate mode config
       * options. ACP v2 fails with method-not-found; use `setSessionConfigOption`.
       */
      readonly setSessionMode: (
        payload: AcpSchemaV1.SetSessionModeRequest,
      ) => Effect.Effect<AcpSchemaV1.SetSessionModeResponse, AcpError.AcpError>;
      readonly setSessionConfigOption: (
        payload: AcpSchema.SetSessionConfigOptionRequest,
      ) => Effect.Effect<AcpSchema.SetSessionConfigOptionResponse, AcpError.AcpError>;
      readonly prompt: (
        payload: AcpSchema.PromptRequest,
      ) => Effect.Effect<AcpSchema.PromptResponse, AcpError.AcpError>;
      readonly cancel: (
        payload: AcpSchema.CancelNotification,
      ) => Effect.Effect<void, AcpError.AcpError>;
    };
    readonly handleRequestPermission: (
      handler: AcpRequestHandler<
        AcpSchema.RequestPermissionRequest,
        AcpSchema.RequestPermissionResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleElicitation: (
      handler: AcpRequestHandler<
        AcpSchema.CreateElicitationRequest,
        AcpSchema.CreateElicitationResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleMcpConnect: (
      handler: AcpRequestHandler<AcpSchema.ConnectMcpRequest, AcpSchema.ConnectMcpResponse>,
    ) => Effect.Effect<void>;
    readonly handleMcpMessage: (
      handler: AcpRequestHandler<AcpSchema.MessageMcpRequest, AcpSchema.MessageMcpResponse>,
    ) => Effect.Effect<void>;
    readonly handleMcpDisconnect: (
      handler: AcpRequestHandler<AcpSchema.DisconnectMcpRequest, AcpSchema.DisconnectMcpResponse>,
    ) => Effect.Effect<void>;
    readonly handleMcpNotification: (
      handler: (
        notification: AcpSchema.MessageMcpNotification,
      ) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleReadTextFile: (
      handler: AcpRequestHandler<AcpSchema.ReadTextFileRequest, AcpSchema.ReadTextFileResponse>,
    ) => Effect.Effect<void>;
    readonly handleWriteTextFile: (
      handler: AcpRequestHandler<
        AcpSchema.WriteTextFileRequest,
        AcpSchema.WriteTextFileResponse | void
      >,
    ) => Effect.Effect<void>;
    readonly handleCreateTerminal: (
      handler: AcpRequestHandler<AcpSchema.CreateTerminalRequest, AcpSchema.CreateTerminalResponse>,
    ) => Effect.Effect<void>;
    readonly handleTerminalOutput: (
      handler: AcpRequestHandler<AcpSchema.TerminalOutputRequest, AcpSchema.TerminalOutputResponse>,
    ) => Effect.Effect<void>;
    readonly handleTerminalWaitForExit: (
      handler: AcpRequestHandler<
        AcpSchema.WaitForTerminalExitRequest,
        AcpSchema.WaitForTerminalExitResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleTerminalKill: (
      handler: AcpRequestHandler<
        AcpSchema.KillTerminalRequest,
        AcpSchema.KillTerminalResponse | void
      >,
    ) => Effect.Effect<void>;
    readonly handleTerminalRelease: (
      handler: AcpRequestHandler<
        AcpSchema.ReleaseTerminalRequest,
        AcpSchema.ReleaseTerminalResponse | void
      >,
    ) => Effect.Effect<void>;
    readonly handleSessionUpdate: (
      handler: (
        notification: AcpSchema.SessionNotification,
      ) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleElicitationComplete: (
      handler: (
        notification: AcpSchema.CompleteElicitationNotification,
      ) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleUnknownExtRequest: (
      handler: (
        method: string,
        params: Schema.Json | undefined,
        context: AcpProtocol.AcpRequestContext,
      ) => Effect.Effect<unknown, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleUnknownExtNotification: (
      handler: (
        method: string,
        params: Schema.Json | undefined,
      ) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleExtRequest: <A, I>(
      method: string,
      payload: Schema.Codec<A, I>,
      handler: AcpRequestHandler<A, unknown>,
    ) => Effect.Effect<void>;
    readonly handleExtNotification: <A, I>(
      method: string,
      payload: Schema.Codec<A, I>,
      handler: (payload: A) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
  }
>()("effect-acp/client/AcpClient") {}

interface AcpCoreRequestHandlers {
  requestPermission?: AcpRequestHandler<
    AcpSchema.RequestPermissionRequest,
    AcpSchema.RequestPermissionResponse
  >;
  elicitation?: AcpRequestHandler<
    AcpSchema.CreateElicitationRequest,
    AcpSchema.CreateElicitationResponse
  >;
  mcpConnect?: AcpRequestHandler<AcpSchema.ConnectMcpRequest, AcpSchema.ConnectMcpResponse>;
  mcpMessage?: AcpRequestHandler<AcpSchema.MessageMcpRequest, AcpSchema.MessageMcpResponse>;
  mcpDisconnect?: AcpRequestHandler<
    AcpSchema.DisconnectMcpRequest,
    AcpSchema.DisconnectMcpResponse
  >;
  readTextFile?: AcpRequestHandler<AcpSchema.ReadTextFileRequest, AcpSchema.ReadTextFileResponse>;
  writeTextFile?: AcpRequestHandler<
    AcpSchema.WriteTextFileRequest,
    AcpSchema.WriteTextFileResponse | void
  >;
  createTerminal?: AcpRequestHandler<
    AcpSchema.CreateTerminalRequest,
    AcpSchema.CreateTerminalResponse
  >;
  terminalOutput?: AcpRequestHandler<
    AcpSchema.TerminalOutputRequest,
    AcpSchema.TerminalOutputResponse
  >;
  terminalWaitForExit?: AcpRequestHandler<
    AcpSchema.WaitForTerminalExitRequest,
    AcpSchema.WaitForTerminalExitResponse
  >;
  terminalKill?: AcpRequestHandler<
    AcpSchema.KillTerminalRequest,
    AcpSchema.KillTerminalResponse | void
  >;
  terminalRelease?: AcpRequestHandler<
    AcpSchema.ReleaseTerminalRequest,
    AcpSchema.ReleaseTerminalResponse | void
  >;
}

interface AcpNotificationHandlers {
  readonly sessionUpdate: BufferedNotificationHandler<AcpSchema.SessionNotification>;
  readonly elicitationComplete: BufferedNotificationHandler<AcpSchema.CompleteElicitationNotification>;
}

interface BufferedNotificationHandler<A> {
  readonly handlers: Array<(notification: A) => Effect.Effect<void, AcpError.AcpError>>;
  readonly pending: Array<A>;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type AcpMeta = NonNullable<AcpSchemaV2.InitializeRequest["_meta"]>;

interface MutableToolCallUpdate {
  toolCallId: string;
  name?: string | null;
  title?: string | null;
  kind?: AcpSchema.ToolKind | null;
  status?: AcpSchema.ToolCallStatus | null;
  content?: ReadonlyArray<AcpSchema.ToolCallContent> | null;
  locations?: ReadonlyArray<AcpSchema.ToolCallLocation> | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  _meta?: AcpMeta | null;
}

interface MutableBooleanConfigOption {
  type: "boolean";
  id: string;
  name: string;
  currentValue: boolean;
  description?: string | null;
  category?: string | null;
  _meta?: AcpMeta | null;
}

interface MutableSelectConfigOption {
  type: "select";
  id: string;
  name: string;
  currentValue: string;
  options: AcpSchema.SessionConfigSelectOptions;
  description?: string | null;
  category?: string | null;
  _meta?: AcpMeta | null;
}

interface MutableStdioMcpServer {
  type: "stdio";
  name: string;
  command: string;
  args?: ReadonlyArray<string>;
  env?: ReadonlyArray<AcpSchemaV2.EnvVariable>;
  _meta?: AcpMeta | null;
}

type MutableV2ResumeRequest = Mutable<AcpSchemaV2.ResumeSessionRequest>;

interface MutableSessionCapabilities {
  list: Record<string, never>;
  resume: Record<string, never>;
  close: Record<string, never>;
  delete?: Record<string, never>;
  fork?: Record<string, never>;
  additionalDirectories?: Record<string, never>;
}

interface MutableAgentCapabilities {
  loadSession: boolean;
  promptCapabilities: {
    readonly image: boolean;
    readonly audio: boolean;
    readonly embeddedContext: boolean;
  };
  mcpCapabilities: {
    readonly stdio: boolean;
    readonly http: boolean;
    readonly acp: boolean;
  };
  sessionCapabilities?: MutableSessionCapabilities;
  providers?: Record<string, never>;
  auth?: { readonly logout: Record<string, never> };
}

interface MutableAuthMethodBase {
  id: string;
  name: string;
  description?: string | null;
  _meta?: AcpMeta | null;
}

interface MutableTerminalAuthMethod extends MutableAuthMethodBase {
  type: "terminal";
  args?: ReadonlyArray<string>;
  env?: Readonly<Record<string, string>>;
}

interface MutableInitializeResponse {
  protocolVersion: number;
  agentInfo?: AcpSchemaV2.Implementation | null;
  agentCapabilities: MutableAgentCapabilities;
  authMethods?: ReadonlyArray<AcpSchema.AuthMethod>;
  _meta?: AcpMeta | null;
}

interface MutableV2ClientCapabilities {
  auth?: { readonly terminal: Record<string, never> };
  elicitation?: AcpSchemaV2.ElicitationCapabilities | null;
  _meta?: AcpMeta | null;
}

interface MutableV2InitializeRequest {
  protocolVersion: number;
  info: AcpSchemaV2.Implementation;
  capabilities: MutableV2ClientCapabilities;
  _meta?: AcpMeta | null;
}

interface MutableNegotiatingInitializeRequest extends Mutable<AcpSchemaV2.InitializeRequest> {
  clientCapabilities: AcpSchema.ClientCapabilities;
  clientInfo?: AcpSchemaV2.Implementation | null;
}

interface MutableV2SessionSetupResponse {
  sessionId?: string;
  configOptions?: ReadonlyArray<AcpSchema.SessionConfigOption>;
  _meta?: AcpMeta | null;
}

interface MutablePermissionRequest {
  sessionId: string;
  title: string;
  description?: string | null;
  subject?: AcpSchemaV2.RequestPermissionSubject | null;
  toolCall: AcpSchema.ToolCallUpdate;
  options: ReadonlyArray<AcpSchemaV2.PermissionOption>;
  _meta?: AcpMeta | null;
}

interface MutablePromptResponse {
  stopReason: AcpSchema.StopReason;
  usage?: AcpSchemaV2.Usage | null;
  error?: AcpSchemaV2.Error | null;
  _meta?: AcpMeta | null;
}

type MutableClientProtocolOptions = Mutable<AcpProtocol.AcpPatchedProtocolOptions>;

function isKnownContentBlock(
  content: AcpSchemaV2.ContentBlock,
): content is Exclude<AcpSchema.ContentBlock, { readonly type: "_t3_unknown" }> {
  return (
    content.type === "text" ||
    content.type === "image" ||
    content.type === "audio" ||
    content.type === "resource_link" ||
    content.type === "resource"
  );
}

function isToolCallContentType<T extends "content" | "terminal" | "diff">(
  content: AcpSchemaV2.ToolCallContent,
  type: T,
): content is Extract<AcpSchemaV2.ToolCallContent, { readonly type: T }> {
  return content.type === type;
}

function isConfigOptionType<T extends "boolean" | "select">(
  option: AcpSchemaV2.SessionConfigOption,
  type: T,
): option is Extract<AcpSchemaV2.SessionConfigOption, { readonly type: T }> {
  return option.type === type;
}

function isSessionUpdateKind<
  T extends
    | "user_message_chunk"
    | "agent_message_chunk"
    | "agent_thought_chunk"
    | "user_message"
    | "agent_message"
    | "agent_thought"
    | "tool_call_update"
    | "tool_call_content_chunk"
    | "config_option_update"
    | "available_commands_update",
>(
  update: AcpSchemaV2.SessionUpdate,
  ...kinds: ReadonlyArray<T>
): update is Extract<AcpSchemaV2.SessionUpdate, { readonly sessionUpdate: T }> {
  return kinds.some((kind) => kind === update.sessionUpdate);
}

function isPassthroughSessionUpdate(update: AcpSchemaV2.SessionUpdate): update is Extract<
  AcpSchemaV2.SessionUpdate,
  {
    readonly sessionUpdate:
      | "state_update"
      | "terminal_update"
      | "terminal_output_chunk"
      | "plan_update"
      | "plan_removed"
      | "session_info_update"
      | "usage_update"
      | "compaction_update"
      | "compaction_summary_chunk";
  }
> {
  return (
    update.sessionUpdate === "state_update" ||
    update.sessionUpdate === "terminal_update" ||
    update.sessionUpdate === "terminal_output_chunk" ||
    update.sessionUpdate === "plan_update" ||
    update.sessionUpdate === "plan_removed" ||
    update.sessionUpdate === "session_info_update" ||
    update.sessionUpdate === "usage_update" ||
    update.sessionUpdate === "compaction_update" ||
    update.sessionUpdate === "compaction_summary_chunk"
  );
}

function isTextCommandInput(
  input: AcpSchemaV2.AvailableCommandInput | null | undefined,
): input is Extract<AcpSchemaV2.AvailableCommandInput, { readonly type: "text" }> {
  return input?.type === "text";
}

function isTerminalAuthMethod(
  method: AcpSchemaV2.AuthMethod,
): method is Extract<AcpSchemaV2.AuthMethod, { readonly type: "terminal" }> {
  return method.type === "terminal";
}

function isToolCallPermissionSubject(
  subject: AcpSchemaV2.RequestPermissionSubject | null | undefined,
): subject is Extract<AcpSchemaV2.RequestPermissionSubject, { readonly type: "tool_call" }> {
  return subject?.type === "tool_call" && "toolCall" in subject;
}

function isIdleStateUpdate(
  update: AcpSchema.SessionUpdate,
): update is Extract<
  AcpSchema.SessionUpdate,
  { readonly sessionUpdate: "state_update"; readonly state: "idle" }
> {
  return update.sessionUpdate === "state_update" && update.state === "idle";
}

function normalizeContentBlock(content: AcpSchemaV2.ContentBlock): AcpSchema.ContentBlock {
  if (isKnownContentBlock(content)) return content;

  return { type: "_t3_unknown", originalType: content.type, raw: content };
}

function normalizeToolCallContent(content: AcpSchemaV2.ToolCallContent): AcpSchema.ToolCallContent {
  if (isToolCallContentType(content, "content")) {
    return { ...content, content: normalizeContentBlock(content.content) };
  }

  if (isToolCallContentType(content, "terminal") || isToolCallContentType(content, "diff")) {
    return content;
  }

  return { type: "_t3_unknown", originalType: content.type, raw: content };
}

function normalizeToolCallUpdate(update: AcpSchemaV2.ToolCallUpdate): AcpSchema.ToolCallUpdate {
  const normalized: MutableToolCallUpdate = { toolCallId: update.toolCallId };

  if (update.name !== undefined) normalized.name = update.name;

  if (update.title !== undefined) normalized.title = update.title;

  if (update.kind !== undefined) normalized.kind = update.kind;

  if (update.status !== undefined) normalized.status = update.status;

  if (update.content !== undefined) {
    normalized.content =
      update.content === null ? null : update.content.map(normalizeToolCallContent);
  }

  if (update.locations !== undefined) normalized.locations = update.locations;

  if (update.rawInput !== undefined) normalized.rawInput = update.rawInput;

  if (update.rawOutput !== undefined) normalized.rawOutput = update.rawOutput;

  if (update._meta !== undefined) normalized._meta = update._meta;

  return normalized;
}

function normalizeConfigOption(
  option: AcpSchemaV2.SessionConfigOption,
): AcpSchema.SessionConfigOption | undefined {
  if (isConfigOptionType(option, "boolean")) {
    const normalized: MutableBooleanConfigOption = {
      type: "boolean",
      id: option.configId,
      name: option.name,
      currentValue: option.currentValue,
    };

    if (option.description !== undefined) normalized.description = option.description;

    if (option.category !== undefined) normalized.category = option.category;

    if (option._meta !== undefined) normalized._meta = option._meta;

    return normalized;
  }

  if (isConfigOptionType(option, "select")) {
    const normalized: MutableSelectConfigOption = {
      type: "select",
      id: option.configId,
      name: option.name,
      currentValue: option.currentValue,
      options: option.options,
    };

    if (option.description !== undefined) normalized.description = option.description;

    if (option.category !== undefined) normalized.category = option.category;

    if (option._meta !== undefined) normalized._meta = option._meta;

    return normalized;
  }

  return undefined;
}

function normalizeConfigOptions(
  options: ReadonlyArray<AcpSchemaV2.SessionConfigOption> | undefined,
): ReadonlyArray<AcpSchema.SessionConfigOption> | undefined {
  return options?.flatMap((option) => {
    const normalized = normalizeConfigOption(option);

    return normalized === undefined ? [] : [normalized];
  });
}

function normalizeSessionUpdate(
  notification: AcpSchemaV2.UpdateSessionNotification,
): AcpSchema.SessionNotification {
  const update = notification.update;

  const base =
    notification._meta === undefined
      ? { sessionId: notification.sessionId }
      : { sessionId: notification.sessionId, _meta: notification._meta };

  if (
    isSessionUpdateKind(update, "user_message_chunk", "agent_message_chunk", "agent_thought_chunk")
  ) {
    return { ...base, update: { ...update, content: normalizeContentBlock(update.content) } };
  }

  if (isSessionUpdateKind(update, "user_message", "agent_message", "agent_thought")) {
    const content = update.content;

    const normalizedUpdate =
      content === undefined
        ? { ...update }
        : {
            ...update,
            content: content === null ? null : content.map(normalizeContentBlock),
          };

    // SAFETY: Spreading a narrowed message variant preserves its exact sessionUpdate discriminant.
    return { ...base, update: normalizedUpdate } as AcpSchema.SessionNotification;
  }

  if (isSessionUpdateKind(update, "tool_call_update")) {
    return {
      ...base,
      update: { sessionUpdate: "tool_call_update", ...normalizeToolCallUpdate(update) },
    };
  }

  if (isSessionUpdateKind(update, "tool_call_content_chunk")) {
    return {
      ...base,
      update:
        update._meta === undefined
          ? {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId: update.toolCallId,
              content: normalizeToolCallContent(update.content),
            }
          : {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId: update.toolCallId,
              content: normalizeToolCallContent(update.content),
              _meta: update._meta,
            },
    };
  }

  if (isSessionUpdateKind(update, "config_option_update")) {
    const configOptions = update.configOptions.flatMap((option) => {
      const normalized = normalizeConfigOption(option);

      return normalized === undefined ? [] : [normalized];
    });

    return {
      ...base,
      update:
        update._meta === undefined
          ? { sessionUpdate: "config_option_update", configOptions }
          : { sessionUpdate: "config_option_update", configOptions, _meta: update._meta },
    };
  }

  if (isPassthroughSessionUpdate(update)) {
    // SAFETY: Passthrough v2 session update variants conform to the compat SessionUpdate union.
    return { ...base, update } as AcpSchema.SessionNotification;
  }

  if (isSessionUpdateKind(update, "available_commands_update")) {
    return {
      ...base,
      update: {
        ...update,
        availableCommands: update.availableCommands.map((command) => ({
          ...command,
          input: isTextCommandInput(command.input) ? command.input : null,
        })),
      },
    };
  }

  const notice = decodeNoticeUpdate(update);

  if (Option.isSome(notice)) return { ...base, update: notice.value };

  return {
    ...base,
    update: {
      sessionUpdate: "_t3_unknown",
      originalSessionUpdate: update.sessionUpdate,
      raw: update,
    },
  };
}

function normalizeV1SessionUpdate(
  notification: AcpSchemaV1.SessionNotification,
): AcpSchema.SessionNotification {
  // v1 passes unknown updates through raw, so a malformed notice must not reach consumers as one.
  if (isNoticeUpdateHeader(notification.update)) {
    const notice = decodeNoticeUpdate(notification.update);

    return {
      ...notification,
      update: Option.isSome(notice)
        ? notice.value
        : {
            sessionUpdate: "_t3_unknown",
            originalSessionUpdate: "notice",
            raw: notification.update,
          },
    };
  }

  const update = notification.update;

  if (update.sessionUpdate === "available_commands_update") {
    return {
      ...notification,
      update: {
        ...update,
        availableCommands: update.availableCommands.map((command) => {
          const { input, ...rest } = command;

          return input == null
            ? { ...rest }
            : { ...rest, input: { type: "text" as const, hint: input.hint } };
        }),
      },
    };
  }

  // v1 defines a null tool name as unchanged; v2 consumers read null as a clear.
  if (
    (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
    update.name === null
  ) {
    const { name: _name, ...rest } = update;

    // SAFETY: Stripping null `name` aligns the v1 tool update with the compat ToolCallUpdate contract.
    return { ...notification, update: rest } as AcpSchema.SessionNotification;
  }

  // SAFETY: Remaining v1 session updates share the compat SessionUpdate union after command/notice normalization.
  return notification as AcpSchema.SessionNotification;
}

function toV2McpServer(server: AcpSchema.McpServer): AcpSchemaV2.McpServer {
  if ("type" in server) return server;

  const normalized: MutableStdioMcpServer = {
    type: "stdio",
    name: server.name,
    command: server.command,
  };

  if (server.args !== undefined) normalized.args = server.args;

  if (server.env !== undefined) normalized.env = server.env;

  if (server._meta !== undefined) normalized._meta = server._meta;

  return normalized;
}

function toV2ResumeRequest(
  request: AcpSchema.ResumeSessionRequest,
  replayFrom?: AcpSchemaV2.ReplayFrom,
): AcpSchemaV2.ResumeSessionRequest {
  const { mcpServers, ...rest } = request;
  const normalized: MutableV2ResumeRequest = { ...rest };

  if (mcpServers !== undefined) normalized.mcpServers = mcpServers.map(toV2McpServer);

  if (replayFrom !== undefined) normalized.replayFrom = replayFrom;

  return normalized;
}

function toV2ForkRequest(request: AcpSchema.ForkSessionRequest): AcpSchemaV2.ForkSessionRequest {
  const { mcpServers, ...rest } = request;

  return mcpServers === undefined
    ? { ...rest }
    : { ...rest, mcpServers: mcpServers.map(toV2McpServer) };
}

function normalizeAuthMethod(method: AcpSchemaV2.AuthMethod): AcpSchema.AuthMethod | undefined {
  const base: MutableAuthMethodBase = {
    id: method.methodId,
    name: method.name,
  };

  if (method.description !== undefined) base.description = method.description;

  if (method._meta !== undefined) base._meta = method._meta;

  const envVar = decodeEnvVarAuthMethod(method);

  if (Option.isSome(envVar)) {
    const vars = envVar.value.vars.map((variable) =>
      variable.label !== undefined
        ? { name: variable.name, label: variable.label }
        : { name: variable.name },
    );

    return Predicate.isString(envVar.value.link)
      ? { ...base, type: "env_var", vars, link: envVar.value.link }
      : { ...base, type: "env_var", vars };
  }

  if (method.type === "agent") return { ...base, type: "agent" };

  if (!isTerminalAuthMethod(method)) return undefined;

  const terminal: MutableTerminalAuthMethod = { ...base, type: "terminal" };

  if (method.args !== undefined) terminal.args = method.args;

  if (method.env !== undefined) {
    terminal.env = Object.fromEntries(
      method.env.map((variable) => [variable.name, variable.value]),
    );
  }

  return terminal;
}

function normalizeInitializeResponse(
  response: AcpSchemaV2.InitializeResponse,
): AcpSchema.InitializeResponse {
  const session = response.capabilities?.session;
  const prompt = session?.prompt;
  const mcp = session?.mcp;

  const agentCapabilities: MutableAgentCapabilities = {
    loadSession: session !== undefined && session !== null,
    promptCapabilities: {
      image: prompt?.image != null,
      audio: prompt?.audio != null,
      embeddedContext: prompt?.embeddedContext != null,
    },
    mcpCapabilities: {
      stdio: mcp?.stdio != null,
      http: mcp?.http != null,
      acp: mcp?.acp != null,
    },
  };

  if (session != null) {
    const sessionCapabilities: MutableSessionCapabilities = {
      list: {},
      resume: {},
      close: {},
    };

    if (session.delete != null) sessionCapabilities.delete = {};

    if (session.fork != null) sessionCapabilities.fork = {};

    if (session.additionalDirectories != null) sessionCapabilities.additionalDirectories = {};
    agentCapabilities.sessionCapabilities = sessionCapabilities;
  }

  if (response.capabilities?.providers != null) agentCapabilities.providers = {};

  if (response.authMethods !== undefined && response.authMethods.length > 0) {
    agentCapabilities.auth = { logout: {} };
  }

  const normalized: MutableInitializeResponse = {
    protocolVersion: response.protocolVersion,
    agentInfo: response.info,
    agentCapabilities,
  };

  if (response.authMethods !== undefined) {
    normalized.authMethods = response.authMethods.flatMap((method) => {
      const converted = normalizeAuthMethod(method);

      return converted === undefined ? [] : [converted];
    });
  }

  if (response._meta !== undefined) normalized._meta = response._meta;

  return normalized;
}

function toV2InitializeRequest(
  request: AcpSchema.InitializeRequest,
): AcpSchemaV2.InitializeRequest {
  const capabilities = request.clientCapabilities;
  const v2Capabilities: MutableV2ClientCapabilities = {};

  if (capabilities?.auth?.terminal === true) v2Capabilities.auth = { terminal: {} };

  if (capabilities?.elicitation != null) v2Capabilities.elicitation = capabilities.elicitation;

  if (capabilities?._meta !== undefined) v2Capabilities._meta = capabilities._meta;

  const v2Request: MutableV2InitializeRequest = {
    protocolVersion: 2,
    info: request.clientInfo ?? { name: "t3-code", version: "unknown" },
    capabilities: v2Capabilities,
  };

  if (request._meta !== undefined) v2Request._meta = request._meta;

  return v2Request;
}

function toNegotiatingInitializeRequest(
  request: AcpSchema.InitializeRequest,
): MutableNegotiatingInitializeRequest {
  const negotiating: MutableNegotiatingInitializeRequest = {
    ...toV2InitializeRequest(request),
    clientCapabilities: request.clientCapabilities ?? {},
  };

  if (request.clientInfo !== undefined) negotiating.clientInfo = request.clientInfo;

  return negotiating;
}

function isV2InitializeResponse(
  response: AcpSchemaV1.InitializeResponse | AcpSchemaV2.InitializeResponse,
): response is AcpSchemaV2.InitializeResponse {
  return "info" in response;
}

function normalizeV2SessionSetupResponse(
  response:
    | AcpSchemaV2.NewSessionResponse
    | AcpSchemaV2.ResumeSessionResponse
    | AcpSchemaV2.ForkSessionResponse,
): MutableV2SessionSetupResponse {
  const configOptions = normalizeConfigOptions(response.configOptions);
  const normalized: MutableV2SessionSetupResponse = {};

  if ("sessionId" in response) normalized.sessionId = response.sessionId;

  if (configOptions !== undefined) normalized.configOptions = configOptions;

  if (response._meta !== undefined) normalized._meta = response._meta;

  return normalized;
}

function normalizePermissionRequest(
  request: AcpSchemaV2.RequestPermissionRequest,
  context: AcpProtocol.AcpRequestContext,
): AcpSchema.RequestPermissionRequest {
  const subject = request.subject;

  const toolCall = isToolCallPermissionSubject(subject)
    ? normalizeToolCallUpdate(subject.toolCall)
    : {
        toolCallId:
          subject?.type === "command" &&
          "toolCallId" in subject &&
          Predicate.isString(subject.toolCallId)
            ? subject.toolCallId
            : context.requestId,
        title: request.title,
        kind: subject?.type === "command" ? ("execute" as const) : ("other" as const),
      };

  const normalized: MutablePermissionRequest = {
    sessionId: request.sessionId,
    title: request.title,
    toolCall,
    options: request.options,
  };

  if (request.description !== undefined) normalized.description = request.description;

  if (subject !== undefined) normalized.subject = subject;

  if (request._meta !== undefined) normalized._meta = request._meta;

  return normalized;
}

const decodeMessageMcpNotification = Schema.decodeUnknownEffect(AcpSchemaV2.MessageMcpNotification);

export const make = Effect.fn("effect-acp/AcpClient.make")(function* (
  stdio: AcpProtocol.AcpStdio,
  options: AcpClientOptions = {},
  terminationError?: Effect.Effect<AcpError.AcpError>,
): Effect.fn.Return<AcpClient["Service"], never, Scope.Scope> {
  const coreHandlers: AcpCoreRequestHandlers = {};

  const notificationHandlers: AcpNotificationHandlers = {
    sessionUpdate: { handlers: [], pending: [] },
    elicitationComplete: { handlers: [], pending: [] },
  };

  const promptCompletions = new Map<
    string,
    Deferred.Deferred<AcpSchema.PromptResponse, AcpError.AcpError>
  >();

  const extRequestHandlers = new Map<string, AcpRequestHandler<Schema.Json | undefined, unknown>>();

  const extNotificationHandlers = new Map<
    string,
    (params: Schema.Json | undefined) => Effect.Effect<void, AcpError.AcpError>
  >();

  let unknownExtRequestHandler:
    | ((
        method: string,
        params: Schema.Json | undefined,
        context: AcpProtocol.AcpRequestContext,
      ) => Effect.Effect<unknown, AcpError.AcpError>)
    | undefined;

  let unknownExtNotificationHandler:
    | ((method: string, params: Schema.Json | undefined) => Effect.Effect<void, AcpError.AcpError>)
    | undefined;

  let negotiatedProtocolGeneration: 1 | 2 | undefined;
  let sessionDeleteSupported = false;
  let advertisedClientCapabilities: AcpSchema.InitializeRequest["clientCapabilities"] | undefined;

  const runNotificationHandlers = <A>(
    registration: BufferedNotificationHandler<A>,
    notification: A,
  ) =>
    Effect.forEach(
      registration.handlers,
      (handler) => isolateNotificationHandler(handler(notification)),
      { discard: true },
    );

  const flushBufferedNotifications = <A>(registration: BufferedNotificationHandler<A>) =>
    Effect.suspend(() => {
      if (registration.handlers.length === 0 || registration.pending.length === 0) {
        return Effect.void;
      }

      const pending = registration.pending.splice(0, registration.pending.length);

      return Effect.forEach(
        pending,
        (notification) => runNotificationHandlers(registration, notification),
        {
          discard: true,
        },
      );
    });

  const dispatchNotification = (notification: AcpProtocol.AcpIncomingNotification) =>
    Match.value(notification).pipe(
      Match.tagsExhaustive({
        SessionUpdate: (sessionUpdate) => {
          // SAFETY: transformSessionUpdate normalizes every incoming SessionUpdate to compat format.
          const normalized = sessionUpdate.params as AcpSchema.SessionNotification;
          const state = normalized.update;

          const completePrompt = isIdleStateUpdate(state)
            ? Effect.suspend(() => {
                const completion = promptCompletions.get(normalized.sessionId);

                if (completion === undefined) return Effect.void;
                promptCompletions.delete(normalized.sessionId);

                const promptResponse: MutablePromptResponse = {
                  stopReason: state.stopReason ?? "end_turn",
                };

                if (state.usage !== undefined) promptResponse.usage = state.usage;

                if (state.error !== undefined) promptResponse.error = state.error;

                if (state._meta !== undefined) promptResponse._meta = state._meta;

                return Deferred.succeed(completion, promptResponse).pipe(Effect.asVoid);
              })
            : Effect.void;

          if (notificationHandlers.sessionUpdate.handlers.length === 0) {
            notificationHandlers.sessionUpdate.pending.push(normalized);

            return completePrompt;
          }

          return Effect.all(
            [
              completePrompt,
              runNotificationHandlers(notificationHandlers.sessionUpdate, normalized),
            ],
            { discard: true },
          );
        },
        ElicitationComplete: (elicitationComplete) => {
          if (notificationHandlers.elicitationComplete.handlers.length === 0) {
            notificationHandlers.elicitationComplete.pending.push(elicitationComplete.params);

            return Effect.void;
          }

          return runNotificationHandlers(
            notificationHandlers.elicitationComplete,
            elicitationComplete.params,
          );
        },
        ExtNotification: (extNotification) => {
          const handler = extNotificationHandlers.get(extNotification.method);

          if (handler) {
            return handler(extNotification.params);
          }

          return unknownExtNotificationHandler
            ? unknownExtNotificationHandler(extNotification.method, extNotification.params)
            : Effect.void;
        },
      }),
    );

  const dispatchExtRequest = (
    method: string,
    params: Schema.Json | undefined,
    context: AcpProtocol.AcpRequestContext,
  ) => {
    const handler = extRequestHandlers.get(method);

    if (handler) {
      return handler(params, context);
    }

    return unknownExtRequestHandler
      ? unknownExtRequestHandler(method, params, context)
      : Effect.fail(AcpError.AcpRequestError.methodNotFound(method));
  };

  const protocolOptions: MutableClientProtocolOptions = {
    stdio,
    serverRequestMethods: new Set(AcpRpcs.CompatClientRpcs.requests.keys()),
    onTermination: (error) =>
      Effect.all(
        [
          ...Array.from(promptCompletions.values(), (completion) =>
            Deferred.fail(completion, error).pipe(Effect.asVoid),
          ),
          options.onTermination?.(error) ?? Effect.void,
        ],
        { discard: true },
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            promptCompletions.clear();
          }),
        ),
      ),
    transformSessionUpdate: (notification) => {
      // SAFETY: Negotiated generation selects whether raw wire updates conform to v1 or v2 schema.
      const normalized =
        negotiatedProtocolGeneration === 1
          ? normalizeV1SessionUpdate(notification as AcpSchemaV1.SessionNotification)
          : normalizeSessionUpdate(notification as AcpSchemaV2.UpdateSessionNotification);

      return options.transformSessionUpdate?.(normalized) ?? normalized;
    },
    onNotification: dispatchNotification,
    onExtRequest: dispatchExtRequest,
  };

  if (terminationError !== undefined) protocolOptions.terminationError = terminationError;

  if (options.logIncoming !== undefined) protocolOptions.logIncoming = options.logIncoming;

  if (options.logOutgoing !== undefined) protocolOptions.logOutgoing = options.logOutgoing;

  if (options.logger !== undefined) protocolOptions.logger = options.logger;

  if (options.onIncomingRequest !== undefined) {
    protocolOptions.onIncomingRequest = options.onIncomingRequest;
  }

  if (options.onOutgoingResponseFailure !== undefined) {
    protocolOptions.onOutgoingResponseFailure = options.onOutgoingResponseFailure;
  }

  if (options.onOutgoingResponse !== undefined) {
    protocolOptions.onOutgoingResponse = options.onOutgoingResponse;
  }

  if (options.onUndecodableNotification !== undefined) {
    protocolOptions.onUndecodableNotification = options.onUndecodableNotification;
  }

  const transport = yield* AcpProtocol.makeAcpPatchedProtocol(protocolOptions);

  const requestContext = (
    requestId: RpcMessage.RequestId,
    method: string,
  ): AcpProtocol.AcpRequestContext => ({
    requestId: AcpProtocol.acpRequestIdentity(requestId),
    method,
  });

  const layerClientHandler = AcpRpcs.CompatClientRpcs.toLayer(
    AcpRpcs.CompatClientRpcs.of({
      [CLIENT_METHODS.session_request_permission]: (payload, { requestId }) => {
        const context = requestContext(requestId, CLIENT_METHODS.session_request_permission);

        // SAFETY: Presence of `toolCall` identifies a v1 RequestPermissionRequest matching compat shape.
        const normalizedPayload =
          "toolCall" in payload
            ? (payload as AcpSchema.RequestPermissionRequest)
            : normalizePermissionRequest(payload, context);

        return runHandler(
          coreHandlers.requestPermission,
          normalizedPayload,
          CLIENT_METHODS.session_request_permission,
          context,
        );
      },
      [AcpRpcs.V1_CLIENT_METHODS.session_elicitation]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.elicitation,
          payload,
          AcpRpcs.V1_CLIENT_METHODS.session_elicitation,
          requestContext(requestId, AcpRpcs.V1_CLIENT_METHODS.session_elicitation),
        ).pipe(
          Effect.map(({ _meta, ...action }) =>
            _meta === undefined ? { action } : { action, _meta },
          ),
        ),
      [AcpRpcs.V1_CLIENT_METHODS.unstable_session_elicitation]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.elicitation,
          payload,
          AcpRpcs.V1_CLIENT_METHODS.unstable_session_elicitation,
          requestContext(requestId, AcpRpcs.V1_CLIENT_METHODS.unstable_session_elicitation),
        ).pipe(
          Effect.map(({ _meta, ...action }) =>
            _meta === undefined ? { action } : { action, _meta },
          ),
        ),
      [CLIENT_METHODS.elicitation_create]: (payload, { requestId }) =>
        decodeElicitationRequest(payload).pipe(
          Effect.mapError((cause) =>
            AcpError.AcpRequestError.invalidExtensionPayload(
              CLIENT_METHODS.elicitation_create,
              cause,
            ).toProtocolError(),
          ),
          Effect.filterOrFail(
            (request) =>
              advertisedClientCapabilities === undefined ||
              (request.mode !== "form" && request.mode !== "url") ||
              advertisedClientCapabilities.elicitation?.[request.mode] != null,
            (request) =>
              AcpError.AcpRequestError.invalidParams(
                `Elicitation mode '${request.mode}' was not advertised by the client.`,
              ).toProtocolError(),
          ),
          Effect.flatMap((request) =>
            runHandler(
              coreHandlers.elicitation,
              request,
              CLIENT_METHODS.elicitation_create,
              requestContext(requestId, CLIENT_METHODS.elicitation_create),
            ),
          ),
        ),
      [CLIENT_METHODS.mcp_connect]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.mcpConnect,
          payload,
          CLIENT_METHODS.mcp_connect,
          requestContext(requestId, CLIENT_METHODS.mcp_connect),
        ),
      [CLIENT_METHODS.mcp_message]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.mcpMessage,
          payload,
          CLIENT_METHODS.mcp_message,
          requestContext(requestId, CLIENT_METHODS.mcp_message),
        ),
      [CLIENT_METHODS.mcp_disconnect]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.mcpDisconnect,
          payload,
          CLIENT_METHODS.mcp_disconnect,
          requestContext(requestId, CLIENT_METHODS.mcp_disconnect),
        ),
      [AcpRpcs.V1_CLIENT_METHODS.fs_read_text_file]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.readTextFile,
          payload,
          AcpRpcs.V1_CLIENT_METHODS.fs_read_text_file,
          requestContext(requestId, AcpRpcs.V1_CLIENT_METHODS.fs_read_text_file),
        ),
      [AcpRpcs.V1_CLIENT_METHODS.fs_write_text_file]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.writeTextFile,
          payload,
          AcpRpcs.V1_CLIENT_METHODS.fs_write_text_file,
          requestContext(requestId, AcpRpcs.V1_CLIENT_METHODS.fs_write_text_file),
        ).pipe(Effect.map((result) => result ?? {})),
      [AcpRpcs.V1_CLIENT_METHODS.terminal_create]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.createTerminal,
          payload,
          AcpRpcs.V1_CLIENT_METHODS.terminal_create,
          requestContext(requestId, AcpRpcs.V1_CLIENT_METHODS.terminal_create),
        ),
      [AcpRpcs.V1_CLIENT_METHODS.terminal_output]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.terminalOutput,
          payload,
          AcpRpcs.V1_CLIENT_METHODS.terminal_output,
          requestContext(requestId, AcpRpcs.V1_CLIENT_METHODS.terminal_output),
        ),
      [AcpRpcs.V1_CLIENT_METHODS.terminal_wait_for_exit]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.terminalWaitForExit,
          payload,
          AcpRpcs.V1_CLIENT_METHODS.terminal_wait_for_exit,
          requestContext(requestId, AcpRpcs.V1_CLIENT_METHODS.terminal_wait_for_exit),
        ),
      [AcpRpcs.V1_CLIENT_METHODS.terminal_kill]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.terminalKill,
          payload,
          AcpRpcs.V1_CLIENT_METHODS.terminal_kill,
          requestContext(requestId, AcpRpcs.V1_CLIENT_METHODS.terminal_kill),
        ).pipe(Effect.map((result) => result ?? {})),
      [AcpRpcs.V1_CLIENT_METHODS.terminal_release]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.terminalRelease,
          payload,
          AcpRpcs.V1_CLIENT_METHODS.terminal_release,
          requestContext(requestId, AcpRpcs.V1_CLIENT_METHODS.terminal_release),
        ).pipe(Effect.map((result) => result ?? {})),
    }),
  );

  yield* RpcServer.make(AcpRpcs.CompatClientRpcs, { disableFatalDefects: true }).pipe(
    // runHandler logs handler defects with their method. A reporter inherited
    // from the caller (a WebSocket request, say) would log them again.
    Effect.provideService(ErrorReporter.CurrentErrorReporters, new Set()),
    Effect.provideService(RpcServer.Protocol, transport.serverProtocol),
    Effect.provide(layerClientHandler),
    Effect.forkScoped,
  );

  let nextRpcRequestId = AcpProtocol.RPC_REQUEST_ID_START;

  const rpc = yield* RpcClient.make(AcpRpcs.CompatAgentRpcs, {
    generateRequestId: () => RpcMessage.RequestId(nextRpcRequestId++),
  }).pipe(Effect.provideService(RpcClient.Protocol, transport.clientProtocol));

  return AcpClient.of({
    raw: {
      notifications: transport.incoming,
      request: transport.request,
      notify: transport.notify,
    },
    agent: {
      initialize: (payload) =>
        Effect.suspend(() => {
          advertisedClientCapabilities = payload.clientCapabilities ?? {};

          return callRpc(
            AGENT_METHODS.initialize,
            rpc[AGENT_METHODS.initialize](toNegotiatingInitializeRequest(payload)),
          ).pipe(
            Effect.map((response) => {
              // ACP v1 protocolVersion values were not generation identifiers in
              // every shipped agent. Antigravity, for example, reports version 2
              // with the v1 agentInfo/agentCapabilities response shape.
              const isV2 = isV2InitializeResponse(response);
              negotiatedProtocolGeneration = isV2 ? 2 : 1;

              // SAFETY: Non-v2 InitializeResponse conforms to v1, which matches compat InitializeResponse.
              const normalized = isV2
                ? normalizeInitializeResponse(response)
                : (response as AcpSchema.InitializeResponse);

              sessionDeleteSupported =
                normalized.agentCapabilities?.sessionCapabilities?.delete != null;

              return normalized;
            }),
          );
        }),
      authenticate: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(
              AcpRpcs.V1_AGENT_METHODS.authenticate,
              rpc[AcpRpcs.V1_AGENT_METHODS.authenticate](payload),
            )
          : callRpc(AGENT_METHODS.auth_login, rpc[AGENT_METHODS.auth_login](payload)),
      logout: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(AcpRpcs.V1_AGENT_METHODS.logout, rpc[AcpRpcs.V1_AGENT_METHODS.logout](payload))
          : callRpc(AGENT_METHODS.auth_logout, rpc[AGENT_METHODS.auth_logout](payload)),
      createSession: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(
              AGENT_METHODS.session_new,
              // SAFETY: Generation 1 peers accept v1 NewSessionRequest and reply with v1 NewSessionResponse.
              rpc[AGENT_METHODS.session_new](payload as AcpSchemaV1.NewSessionRequest),
            ).pipe(
              // SAFETY: Generation 1 peers return v1 NewSessionResponse matching compat NewSessionResponse.
              Effect.map((response) => response as AcpSchema.NewSessionResponse),
            )
          : callRpc(
              AGENT_METHODS.session_new,
              rpc[AGENT_METHODS.session_new]({
                ...payload,
                mcpServers: payload.mcpServers.map(toV2McpServer),
              }),
            ).pipe(
              Effect.map(
                (response) =>
                  // SAFETY: Generation 2 peers return v2 NewSessionResponse including sessionId.
                  normalizeV2SessionSetupResponse(
                    response as AcpSchemaV2.NewSessionResponse,
                  ) as AcpSchema.NewSessionResponse,
              ),
            ),
      loadSession: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(
              AcpRpcs.V1_AGENT_METHODS.session_load,
              // SAFETY: Generation 1 peers accept v1 LoadSessionRequest.
              rpc[AcpRpcs.V1_AGENT_METHODS.session_load](payload as AcpSchemaV1.LoadSessionRequest),
            ).pipe(
              // SAFETY: Generation 1 peers return v1 LoadSessionResponse matching compat LoadSessionResponse.
              Effect.map((response) => response as AcpSchema.LoadSessionResponse),
            )
          : callRpc(
              AGENT_METHODS.session_resume,
              rpc[AGENT_METHODS.session_resume](toV2ResumeRequest(payload, { type: "start" })),
            ).pipe(
              Effect.map(
                (response) =>
                  // SAFETY: Generation 2 peers return v2 ResumeSessionResponse.
                  normalizeV2SessionSetupResponse(
                    response as AcpSchemaV2.ResumeSessionResponse,
                  ) as AcpSchema.LoadSessionResponse,
              ),
            ),
      listSessions: (payload) =>
        callRpc(AGENT_METHODS.session_list, rpc[AGENT_METHODS.session_list](payload)).pipe(
          // SAFETY: Both v1 and v2 ListSessionsResponse conform to compat ListSessionsResponse.
          Effect.map((response) => response as AcpSchema.ListSessionsResponse),
        ),
      forkSession: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(
              AGENT_METHODS.session_fork,
              // SAFETY: Generation 1 peers accept v1 ForkSessionRequest.
              rpc[AGENT_METHODS.session_fork](payload as AcpSchemaV1.ForkSessionRequest),
            ).pipe(
              // SAFETY: Generation 1 peers return v1 ForkSessionResponse matching compat ForkSessionResponse.
              Effect.map((response) => response as AcpSchema.ForkSessionResponse),
            )
          : callRpc(
              AGENT_METHODS.session_fork,
              rpc[AGENT_METHODS.session_fork](toV2ForkRequest(payload)),
            ).pipe(
              Effect.map(
                (response) =>
                  // SAFETY: Generation 2 peers return v2 ForkSessionResponse including sessionId.
                  normalizeV2SessionSetupResponse(
                    response as AcpSchemaV2.ForkSessionResponse,
                  ) as AcpSchema.ForkSessionResponse,
              ),
            ),
      resumeSession: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(
              AGENT_METHODS.session_resume,
              // SAFETY: Generation 1 peers accept v1 ResumeSessionRequest.
              rpc[AGENT_METHODS.session_resume](payload as AcpSchemaV1.ResumeSessionRequest),
            ).pipe(
              // SAFETY: Generation 1 peers return v1 ResumeSessionResponse matching compat ResumeSessionResponse.
              Effect.map((response) => response as AcpSchema.ResumeSessionResponse),
            )
          : callRpc(
              AGENT_METHODS.session_resume,
              rpc[AGENT_METHODS.session_resume](
                toV2ResumeRequest(payload, payload.replayFrom ?? undefined),
              ),
            ).pipe(
              Effect.map(
                (response) =>
                  // SAFETY: Generation 2 peers return v2 ResumeSessionResponse.
                  normalizeV2SessionSetupResponse(
                    response as AcpSchemaV2.ResumeSessionResponse,
                  ) as AcpSchema.ResumeSessionResponse,
              ),
            ),
      closeSession: (payload) =>
        callRpc(AGENT_METHODS.session_close, rpc[AGENT_METHODS.session_close](payload)).pipe(
          // SAFETY: Both v1 and v2 CloseSessionResponse conform to compat CloseSessionResponse.
          Effect.map((response) => response as AcpSchema.CloseSessionResponse),
        ),
      deleteSession: (payload) =>
        Effect.suspend(() =>
          sessionDeleteSupported
            ? callRpc(AGENT_METHODS.session_delete, rpc[AGENT_METHODS.session_delete](payload))
            : Effect.fail(AcpError.AcpRequestError.methodNotFound(AGENT_METHODS.session_delete)),
        ),
      listProviders: (payload) =>
        negotiatedProtocolGeneration === 1
          ? Effect.fail(AcpError.AcpRequestError.methodNotFound(AGENT_METHODS.providers_list))
          : callRpc(AGENT_METHODS.providers_list, rpc[AGENT_METHODS.providers_list](payload)),
      setProvider: (payload) =>
        negotiatedProtocolGeneration === 1
          ? Effect.fail(AcpError.AcpRequestError.methodNotFound(AGENT_METHODS.providers_set))
          : callRpc(AGENT_METHODS.providers_set, rpc[AGENT_METHODS.providers_set](payload)),
      disableProvider: (payload) =>
        negotiatedProtocolGeneration === 1
          ? Effect.fail(AcpError.AcpRequestError.methodNotFound(AGENT_METHODS.providers_disable))
          : callRpc(AGENT_METHODS.providers_disable, rpc[AGENT_METHODS.providers_disable](payload)),
      setSessionModel: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(
              AcpRpcs.V1_AGENT_METHODS.session_set_model,
              rpc[AcpRpcs.V1_AGENT_METHODS.session_set_model](payload),
            )
          : Effect.fail(
              AcpError.AcpRequestError.methodNotFound(AcpRpcs.V1_AGENT_METHODS.session_set_model),
            ),
      setSessionMode: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(
              AcpRpcs.V1_AGENT_METHODS.session_set_mode,
              rpc[AcpRpcs.V1_AGENT_METHODS.session_set_mode](payload),
            )
          : Effect.fail(
              AcpError.AcpRequestError.methodNotFound(AcpRpcs.V1_AGENT_METHODS.session_set_mode),
            ),
      setSessionConfigOption: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(
              AGENT_METHODS.session_set_config_option,
              // SAFETY: Generation 1 peers accept v1 SetSessionConfigOptionRequest.
              rpc[AGENT_METHODS.session_set_config_option](
                payload as AcpSchemaV1.SetSessionConfigOptionRequest,
              ),
            ).pipe(
              // SAFETY: Generation 1 peers return v1 SetSessionConfigOptionResponse matching compat shape.
              Effect.map((response) => response as AcpSchema.SetSessionConfigOptionResponse),
            )
          : callRpc(
              AGENT_METHODS.session_set_config_option,
              rpc[AGENT_METHODS.session_set_config_option]({
                ...payload,
                type: "type" in payload && payload.type === "boolean" ? "boolean" : "id",
              }),
            ).pipe(
              Effect.map((response) => ({
                // SAFETY: Generation 2 peers return v2 SetSessionConfigOptionResponse.
                configOptions:
                  normalizeConfigOptions(
                    (response as AcpSchemaV2.SetSessionConfigOptionResponse).configOptions,
                  ) ?? [],
              })),
            ),
      prompt: (payload) =>
        negotiatedProtocolGeneration === 1
          ? callRpc(
              AGENT_METHODS.session_prompt,
              // SAFETY: Generation 1 peers accept v1 PromptRequest.
              rpc[AGENT_METHODS.session_prompt](payload as AcpSchemaV1.PromptRequest),
            ).pipe(
              // SAFETY: Generation 1 peers return v1 PromptResponse matching compat PromptResponse.
              Effect.map((response) => response as AcpSchema.PromptResponse),
            )
          : Effect.gen(function* () {
              const existing = promptCompletions.get(payload.sessionId);

              if (existing !== undefined) {
                return yield* AcpError.AcpRequestError.internalError(
                  `ACP session '${payload.sessionId}' already has an active prompt.`,
                );
              }

              const completion = yield* Deferred.make<
                AcpSchema.PromptResponse,
                AcpError.AcpError
              >();

              promptCompletions.set(payload.sessionId, completion);

              return yield* callRpc(
                AGENT_METHODS.session_prompt,
                // SAFETY: Generation 2 peers accept v2 PromptRequest.
                rpc[AGENT_METHODS.session_prompt](payload as AcpSchemaV2.PromptRequest),
              ).pipe(
                Effect.andThen(Deferred.await(completion)),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (promptCompletions.get(payload.sessionId) === completion) {
                      promptCompletions.delete(payload.sessionId);
                    }
                  }),
                ),
              );
            }),
      cancel: (payload) => transport.notify(AGENT_METHODS.session_cancel, payload),
    },
    handleRequestPermission: Effect.fn("AcpClient.handleRequestPermission")(function (handler) {
      return Effect.suspend(() => {
        coreHandlers.requestPermission = handler;

        return Effect.void;
      });
    }),
    handleElicitation: Effect.fn("AcpClient.handleElicitation")(function (handler) {
      return Effect.suspend(() => {
        coreHandlers.elicitation = handler;

        return Effect.void;
      });
    }),
    handleMcpConnect: Effect.fn("AcpClient.handleMcpConnect")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.mcpConnect = handler;
      });
    }),
    handleMcpMessage: Effect.fn("AcpClient.handleMcpMessage")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.mcpMessage = handler;
      });
    }),
    handleMcpDisconnect: Effect.fn("AcpClient.handleMcpDisconnect")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.mcpDisconnect = handler;
      });
    }),
    handleMcpNotification: Effect.fn("AcpClient.handleMcpNotification")(function (handler) {
      return Effect.sync(() => {
        extNotificationHandlers.set(CLIENT_METHODS.mcp_message, (params) =>
          decodeMessageMcpNotification(params).pipe(
            Effect.mapError(() => AcpError.AcpRequestError.invalidParams()),
            Effect.flatMap(handler),
          ),
        );
      });
    }),
    handleReadTextFile: Effect.fn("AcpClient.handleReadTextFile")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.readTextFile = handler;
      });
    }),
    handleWriteTextFile: Effect.fn("AcpClient.handleWriteTextFile")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.writeTextFile = handler;
      });
    }),
    handleCreateTerminal: Effect.fn("AcpClient.handleCreateTerminal")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.createTerminal = handler;
      });
    }),
    handleTerminalOutput: Effect.fn("AcpClient.handleTerminalOutput")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.terminalOutput = handler;
      });
    }),
    handleTerminalWaitForExit: Effect.fn("AcpClient.handleTerminalWaitForExit")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.terminalWaitForExit = handler;
      });
    }),
    handleTerminalKill: Effect.fn("AcpClient.handleTerminalKill")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.terminalKill = handler;
      });
    }),
    handleTerminalRelease: Effect.fn("AcpClient.handleTerminalRelease")(function (handler) {
      return Effect.sync(() => {
        coreHandlers.terminalRelease = handler;
      });
    }),
    handleSessionUpdate: Effect.fn("AcpClient.handleSessionUpdate")(function (handler) {
      return Effect.suspend(() => {
        notificationHandlers.sessionUpdate.handlers.push(handler);

        return flushBufferedNotifications(notificationHandlers.sessionUpdate);
      });
    }),
    handleElicitationComplete: Effect.fn("AcpClient.handleElicitationComplete")(function (handler) {
      return Effect.suspend(() => {
        notificationHandlers.elicitationComplete.handlers.push(handler);

        return flushBufferedNotifications(notificationHandlers.elicitationComplete);
      });
    }),
    handleUnknownExtRequest: Effect.fn("AcpClient.handleUnknownExtRequest")(function (handler) {
      return Effect.suspend(() => {
        unknownExtRequestHandler = handler;

        return Effect.void;
      });
    }),
    handleUnknownExtNotification: Effect.fn("AcpClient.handleUnknownExtNotification")(
      function (handler) {
        return Effect.suspend(() => {
          unknownExtNotificationHandler = handler;

          return Effect.void;
        });
      },
    ),
    handleExtRequest: Effect.fn("AcpClient.handleExtRequest")(function (method, payload, handler) {
      return Effect.suspend(() => {
        extRequestHandlers.set(method, decodeExtRequestRegistration(method, payload, handler));

        return Effect.void;
      });
    }),
    handleExtNotification: Effect.fn("AcpClient.handleExtNotification")(
      function (method, payload, handler) {
        return Effect.suspend(() => {
          extNotificationHandlers.set(
            method,
            decodeExtNotificationRegistration(method, payload, handler),
          );

          return Effect.void;
        });
      },
    ),
  });
});

export const layerChildProcess = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  options: AcpClientOptions = {},
): Layer.Layer<AcpClient> => {
  const stdio = {
    ...createChildStdio(handle),
    stdin: options.transformStdout?.(handle.stdout) ?? handle.stdout,
  };

  const terminationError = createTerminationError(handle);

  return Layer.effect(AcpClient, make(stdio, options, terminationError));
};
