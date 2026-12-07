import type {
  AgentMessage,
  AgentOptions,
  InteractionUpdate,
  RunResult,
  SDKUserMessage,
  SendOptions,
  SteerAckOutcome,
} from "@cursor/sdk";
import type { OrchestrationV2ProviderSession, ThreadId } from "@t3tools/contracts";

import type {
  CursorAgentSdkOpenInput,
  CursorAgentSdkProtocolLogEvent,
  CursorAgentSdkTextGenerateInput,
  CursorContextUsage,
} from "./CursorAgentSdk.ts";
import { type CursorSdkErrorKind, getCursorSdkErrorKind, tagCursorSdkError } from "./sdk.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Predicate } from "effect";

export type SerializedBackgroundShellEvent =
  | {
      readonly type: "started";
      readonly id: string;
      readonly pid: number | undefined;
      readonly command: string;
    }
  | {
      readonly type: "ended";
      readonly id: string;
      readonly pid: number | undefined;
      readonly command: string;
      readonly stopped: boolean;
      readonly exitCode: number | undefined;
      readonly outputPath: string | undefined;
    };

export interface SerializedWorkerError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly code?: string;
  readonly status?: number;
  readonly sdkErrorKind?: CursorSdkErrorKind;
  /** Names from the SDK's InlineMcpServersBlockedError, which lists the servers a team MCP policy rejected. */
  readonly servers?: ReadonlyArray<string>;
  readonly cause?: SerializedWorkerError;
}

function serializeBlockedMcpServers(
  servers: ReadonlyArray<unknown> | undefined,
): ReadonlyArray<string> | undefined {
  if (servers === undefined) return undefined;

  const names = servers.flatMap((server) => {
    const name = safeDecodeField(decodeErrorName, server)?.name;

    return name === undefined ? [] : [name];
  });

  return names.length === 0 ? undefined : names;
}

export interface SerializedRunnerFailure {
  readonly method: string;
  readonly cause: SerializedWorkerError;
}

export type SerializedRunResult = Omit<RunResult, "error"> & {
  readonly error?: SerializedWorkerError | undefined;
};

export type CursorWorkerRequest =
  | {
      readonly id: number;
      readonly type: "open";
      readonly operation: CursorAgentSdkOpenInput["operation"];
      readonly agentId?: string;
      readonly storeCwd?: string;
      readonly options: AgentOptions;
      readonly threadId: ThreadId;
      readonly providerSessionId: OrchestrationV2ProviderSession["id"];
    }
  | {
      readonly id: number;
      readonly type: "send";
      readonly sessionId: number;
      readonly message: string | SDKUserMessage;
      readonly options?: Omit<SendOptions, "onDelta">;
      readonly summarize?: boolean;
      readonly resume?: boolean;
      readonly listenBackgroundShells?: boolean;
    }
  | {
      readonly id: number;
      readonly type: "stopBackgroundShell";
      readonly sessionId: number;
      readonly shellId: string;
    }
  | {
      readonly id: number;
      readonly type: "steer";
      readonly sendId: number;
      readonly text: string;
    }
  | {
      readonly id: number;
      readonly type: "cancel";
      readonly sendId: number;
    }
  | {
      readonly id: number;
      readonly type: "listMessages";
      readonly sessionId: number;
    }
  | {
      readonly id: number;
      readonly type: "readContextUsage";
      readonly sessionId: number;
    }
  | {
      readonly id: number;
      readonly type: "runCheckpointed";
      readonly sessionId: number;
      readonly runId?: string;
    }
  | {
      readonly id: number;
      readonly type: "rewindAfterRun";
      readonly sessionId: number;
      readonly runId: string;
    }
  | {
      readonly id: number;
      readonly type: "closeSession";
      readonly sessionId: number;
    }
  | {
      readonly id: number;
      readonly type: "cancelTextGenerate";
      readonly textGenerateId: number;
    }
  | {
      /** Closes every session and exits the worker. */
      readonly id: number;
      readonly type: "close";
    }
  | ({
      readonly id: number;
      readonly type: "textGenerate";
    } & CursorAgentSdkTextGenerateInput);

export interface CursorWorkerResponseMap {
  readonly open: { readonly agentId: string };
  readonly send: { readonly runId: string; readonly agentId: string };
  readonly stopBackgroundShell: null;
  readonly steer: SteerAckOutcome;
  readonly cancel: null;
  readonly listMessages: ReadonlyArray<AgentMessage>;
  readonly readContextUsage: CursorContextUsage | null;
  readonly runCheckpointed: boolean;
  readonly rewindAfterRun: null;
  readonly closeSession: null;
  readonly cancelTextGenerate: null;
  readonly close: null;
  readonly textGenerate: SerializedRunResult;
}

export type CursorWorkerResponsePayload = CursorWorkerResponseMap[keyof CursorWorkerResponseMap];

export type CursorWorkerMessage =
  | {
      readonly type: "response";
      readonly id: number;
      readonly ok: true;
      readonly result: CursorWorkerResponsePayload;
    }
  | {
      readonly type: "response";
      readonly id: number;
      readonly ok: false;
      readonly error: SerializedRunnerFailure;
    }
  | {
      readonly type: "delta";
      readonly sendId: number;
      readonly update: InteractionUpdate;
    }
  | {
      readonly type: "startupPhase";
      readonly sendId: number;
      readonly phase: string;
    }
  | {
      readonly type: "runDone";
      readonly sendId: number;
      readonly ok: true;
      readonly result: SerializedRunResult;
    }
  | {
      readonly type: "runDone";
      readonly sendId: number;
      readonly ok: false;
      readonly error: SerializedRunnerFailure;
    }
  | {
      readonly type: "protocolLog";
      readonly providerSessionId: OrchestrationV2ProviderSession["id"];
      readonly sessionId?: number;
      readonly event: CursorAgentSdkProtocolLogEvent;
    }
  | {
      readonly type: "backgroundShell";
      readonly sessionId: number;
      readonly event: SerializedBackgroundShellEvent;
    };

const MAX_ERROR_CAUSE_DEPTH = 8;

const decodeErrorName = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));
const decodeErrorMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }));
const decodeErrorStack = Schema.decodeUnknownOption(Schema.Struct({ stack: Schema.String }));
const decodeErrorCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));
const decodeErrorStatus = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.Number }));
const decodeErrorCause = Schema.decodeUnknownOption(Schema.Struct({ cause: Schema.Unknown }));

const decodeErrorServers = Schema.decodeUnknownOption(
  Schema.Struct({ servers: Schema.Array(Schema.Unknown) }),
);

function safeDecodeField<A>(
  decode: (cause: unknown) => Option.Option<A>,
  cause: unknown,
): A | undefined {
  try {
    return Option.getOrUndefined(decode(cause));
  } catch {
    return undefined;
  }
}

function safeErrorString(cause: unknown): string {
  if (Predicate.isString(cause)) return cause;

  try {
    return String(cause);
  } catch {
    return "[Unserializable error]";
  }
}

interface MutableSerializedWorkerError {
  name: string;
  message: string;
  stack?: string;
  code?: string;
  status?: number;
  sdkErrorKind?: CursorSdkErrorKind;
  servers?: ReadonlyArray<string>;
  cause?: SerializedWorkerError;
}

export function serializeWorkerError(
  cause: unknown,
  depth = 0,
  seen = new Set<object>(),
): SerializedWorkerError {
  if (Predicate.isObjectOrArray(cause)) {
    if (seen.has(cause)) {
      return { name: "Error", message: "[Circular error cause]" };
    }

    seen.add(cause);
    const rawName = safeDecodeField(decodeErrorName, cause)?.name;
    const rawMessage = safeDecodeField(decodeErrorMessage, cause)?.message;
    const rawStack = safeDecodeField(decodeErrorStack, cause)?.stack;
    const rawCode = safeDecodeField(decodeErrorCode, cause)?.code;
    const rawStatus = safeDecodeField(decodeErrorStatus, cause)?.status;
    const servers = serializeBlockedMcpServers(safeDecodeField(decodeErrorServers, cause)?.servers);

    const rawCause =
      depth < MAX_ERROR_CAUSE_DEPTH ? safeDecodeField(decodeErrorCause, cause)?.cause : undefined;

    let sdkErrorKind: CursorSdkErrorKind | undefined;

    try {
      sdkErrorKind = getCursorSdkErrorKind(cause);
    } catch {
      sdkErrorKind = undefined;
    }

    const serialized: MutableSerializedWorkerError = {
      name: rawName !== undefined && rawName.length > 0 ? rawName : "Error",
      message: rawMessage !== undefined ? rawMessage : safeErrorString(cause),
    };

    if (rawStack !== undefined) serialized.stack = rawStack;

    if (rawCode !== undefined) serialized.code = rawCode;

    if (rawStatus !== undefined) serialized.status = rawStatus;

    if (sdkErrorKind !== undefined) serialized.sdkErrorKind = sdkErrorKind;

    if (servers !== undefined) serialized.servers = servers;

    if (rawCause !== undefined) {
      serialized.cause = serializeWorkerError(rawCause, depth + 1, seen);
    }

    return serialized;
  }

  return {
    name: "Error",
    message: safeErrorString(cause),
  };
}

export function deserializeWorkerError(serialized: SerializedWorkerError): Error {
  const error = new Error(
    serialized.message,
    serialized.cause === undefined
      ? undefined
      : { cause: deserializeWorkerError(serialized.cause) },
  );

  error.name = serialized.name;

  if (serialized.stack !== undefined) {
    error.stack = serialized.stack;
  }

  if (serialized.code !== undefined) {
    Reflect.set(error, "code", serialized.code);
  }

  if (serialized.status !== undefined) {
    Reflect.set(error, "status", serialized.status);
  }

  if (serialized.sdkErrorKind !== undefined) {
    tagCursorSdkError(error, serialized.sdkErrorKind);
  }

  if (serialized.servers !== undefined) {
    Reflect.set(
      error,
      "servers",
      serialized.servers.map((name) => ({ name })),
    );
  }

  return error;
}

export function serializeRunResult(result: RunResult): SerializedRunResult {
  if (result.error === undefined) {
    // SAFETY: error is undefined so RunResult is structurally compatible with SerializedRunResult.
    return result as SerializedRunResult;
  }

  return {
    ...result,
    error: serializeWorkerError(result.error),
  };
}

export function deserializeRunResult(result: SerializedRunResult): RunResult {
  if (result.error === undefined) {
    // SAFETY: error is undefined so SerializedRunResult is structurally compatible with RunResult.
    return result as RunResult;
  }

  // SAFETY: SerializedRunResult carries all RunResult fields with a deserialized Error value.
  return {
    ...result,
    error: deserializeWorkerError(result.error),
  } as RunResult;
}

export function encodeWorkerFrame(frame: CursorWorkerRequest | CursorWorkerMessage): string {
  const encoded = JSON.stringify(frame, (_key, value) => {
    if (Predicate.isBigInt(value)) {
      return value.toString();
    }

    if (value instanceof Uint8Array) {
      return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
    }

    return value;
  });

  return `${encoded}\n`;
}

export function decodeWorkerRequest(line: string): CursorWorkerRequest {
  // SAFETY: Worker stdin NDJSON frames are emitted exclusively by encodeWorkerFrame.
  return JSON.parse(line) as CursorWorkerRequest;
}

export function decodeWorkerMessage(line: string): CursorWorkerMessage {
  // SAFETY: Worker stdout NDJSON frames are emitted exclusively by encodeWorkerFrame.
  return JSON.parse(line) as CursorWorkerMessage;
}
