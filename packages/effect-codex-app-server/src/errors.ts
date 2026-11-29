import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type * as SchemaIssue from "effect/SchemaIssue";
import { Predicate } from "effect";

const CodexAppServerRequestOperation = Schema.Literals([
  "decode-payload",
  "encode-payload",
  "handle-request",
  "receive-response",
]);

type CodexAppServerRequestOperation = typeof CodexAppServerRequestOperation.Type;

const CodexAppServerSchemaIssueKind = Schema.Literals([
  "Filter",
  "Encoding",
  "Pointer",
  "Composite",
  "AnyOf",
  "InvalidType",
  "InvalidValue",
  "MissingKey",
  "UnexpectedKey",
  "Forbidden",
  "OneOf",
]);

type CodexAppServerSchemaIssueKind = typeof CodexAppServerSchemaIssueKind.Type;

interface CodexAppServerSchemaIssueDiagnostics {
  readonly issueCount: number;
  readonly issueKinds: ReadonlyArray<CodexAppServerSchemaIssueKind>;
  readonly maximumPathDepth: number;
}

const schemaIssueDiagnostics = (root: SchemaIssue.Issue): CodexAppServerSchemaIssueDiagnostics => {
  let issueCount = 0;
  let maximumPathDepth = 0;
  const issueKinds = new Set<CodexAppServerSchemaIssueKind>();

  const visit = (issue: SchemaIssue.Issue, pathDepth: number): void => {
    issueCount += 1;
    issueKinds.add(issue._tag);
    maximumPathDepth = Math.max(maximumPathDepth, pathDepth);

    Match.value(issue).pipe(
      Match.tag("Filter", "Encoding", (nested) => {
        visit(nested.issue, pathDepth);
      }),
      Match.tag("Pointer", (pointer) => {
        visit(pointer.issue, pathDepth + pointer.path.length);
      }),
      Match.tag("Composite", "AnyOf", (group) => {
        for (const child of group.issues) visit(child, pathDepth);
      }),
      Match.orElse(() => {}),
    );
  };

  visit(root, 0);

  return {
    issueCount,
    issueKinds: [...issueKinds],
    maximumPathDepth,
  };
};

const CodexAppServerPayloadKind = Schema.Literals([
  "null",
  "array",
  "string",
  "number",
  "boolean",
  "bigint",
  "object",
  "symbol",
  "function",
  "undefined",
]);

type CodexAppServerPayloadKind = typeof CodexAppServerPayloadKind.Type;

const payloadKind = <Payload>(payload: Payload): CodexAppServerPayloadKind => {
  if (payload === null) return "null";

  if (payload === undefined) return "undefined";

  if (Array.isArray(payload)) return "array";

  if (Predicate.isString(payload)) return "string";

  if (Predicate.isNumber(payload)) return "number";

  if (Predicate.isBoolean(payload)) return "boolean";

  if (Predicate.isBigInt(payload)) return "bigint";

  if (Predicate.isSymbol(payload)) return "symbol";

  if (Predicate.isFunction(payload)) return "function";

  return "object";
};

const protocolMessageFields = ["id", "method", "params", "result", "error"] as const;

const CodexAppServerProtocolMessageField = Schema.Literals(protocolMessageFields);

export interface CodexAppServerRequestDiagnostics {
  readonly method?: string;
  readonly requestId?: string;
  readonly operation?: CodexAppServerRequestOperation;
  readonly cause?: unknown;
  readonly issueCount?: number;
  readonly issueKinds?: ReadonlyArray<CodexAppServerSchemaIssueKind>;
  readonly maximumPathDepth?: number;
  readonly payloadKind?: CodexAppServerPayloadKind;
}

export const CodexAppServerProtocolParseOperation = Schema.Literals([
  "encode-wire-message",
  "decode-wire-message",
  "route-wire-message",
  "decode-notification-payload",
  "decode-request-payload",
  "decode-response-payload",
]);

export type CodexAppServerProtocolParseOperation = typeof CodexAppServerProtocolParseOperation.Type;

export const CodexAppServerTransportOperation = Schema.Literals([
  "read-input-stream",
  "write-output-stream",
  "read-process-exit-status",
]);

export type CodexAppServerTransportOperation = typeof CodexAppServerTransportOperation.Type;

export interface CodexAppServerProtocolErrorPayload {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

interface ParseErrorFromRequestArgs {
  operation: CodexAppServerProtocolParseOperation;
  method: string;
  cause: CodexAppServerRequestError;
  issueCount?: number;
  issueKinds?: ReadonlyArray<CodexAppServerSchemaIssueKind>;
  maximumPathDepth?: number;
}

interface UnroutableMessageErrorArgs {
  operation: "route-wire-message";
  payloadKind: CodexAppServerPayloadKind;
  presentFields: ReadonlyArray<typeof CodexAppServerProtocolMessageField.Type>;
  method?: string;
  requestId?: string;
}

export class CodexAppServerSpawnError extends Schema.TaggedError<CodexAppServerSpawnError>()(
  "CodexAppServerSpawnError",
  {
    command: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return this.command
      ? `Failed to spawn Codex App Server process for command: ${this.command}`
      : "Failed to spawn Codex App Server process";
  }
}

export class CodexAppServerProcessExitedError extends Schema.TaggedError<CodexAppServerProcessExitedError>()(
  "CodexAppServerProcessExitedError",
  {
    code: Schema.optional(Schema.Number),
    pid: Schema.optionalKey(Schema.Int),
    stderr: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    const base =
      this.code === undefined
        ? "Codex App Server process exited"
        : `Codex App Server process exited with code ${this.code}`;

    return this.stderr ? `${base}: ${this.stderr}` : base;
  }
}

export class CodexAppServerProtocolParseError extends Schema.TaggedError<CodexAppServerProtocolParseError>()(
  "CodexAppServerProtocolParseError",
  {
    operation: CodexAppServerProtocolParseOperation,
    method: Schema.optionalKey(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
    payloadKind: Schema.optionalKey(CodexAppServerPayloadKind),
    presentFields: Schema.optionalKey(Schema.Array(CodexAppServerProtocolMessageField)),
    issueCount: Schema.optionalKey(Schema.Number),
    issueKinds: Schema.optionalKey(Schema.Array(CodexAppServerSchemaIssueKind)),
    maximumPathDepth: Schema.optionalKey(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    const method = this.method === undefined ? "" : ` for method '${this.method}'`;

    return `Codex App Server protocol operation '${this.operation}' failed${method}.`;
  }

  static fromSchemaError(
    operation: CodexAppServerProtocolParseOperation,
    cause: Schema.SchemaError,
    context: { readonly method?: string; readonly requestId?: string } = {},
  ) {
    return new CodexAppServerProtocolParseError({
      operation,
      ...context,
      ...schemaIssueDiagnostics(cause.issue),
      cause,
    });
  }

  static fromRequestError(
    operation: CodexAppServerProtocolParseOperation,
    method: string,
    cause: CodexAppServerRequestError,
  ) {
    const fields: ParseErrorFromRequestArgs = { operation, method, cause };

    if (cause.issueCount !== undefined) fields.issueCount = cause.issueCount;

    if (cause.issueKinds !== undefined) fields.issueKinds = cause.issueKinds;

    if (cause.maximumPathDepth !== undefined) fields.maximumPathDepth = cause.maximumPathDepth;

    return new CodexAppServerProtocolParseError(fields);
  }

  static fromUnroutableMessage(message: Schema.Json) {
    const diagnostics = { payloadKind: payloadKind(message) };

    if (!Predicate.isObject(message)) {
      return new CodexAppServerProtocolParseError({
        operation: "route-wire-message",
        ...diagnostics,
      });
    }

    const presentFields = protocolMessageFields.filter((field) => field in message);

    const method =
      "method" in message && Predicate.isString(message.method) ? message.method : undefined;

    const requestId =
      "id" in message && (Predicate.isString(message.id) || Predicate.isNumber(message.id))
        ? String(message.id)
        : undefined;

    const fields: UnroutableMessageErrorArgs = {
      operation: "route-wire-message",
      ...diagnostics,
      presentFields,
    };

    if (method !== undefined) fields.method = method;

    if (requestId !== undefined) fields.requestId = requestId;

    return new CodexAppServerProtocolParseError(fields);
  }
}

export class CodexAppServerTransportError extends Schema.TaggedError<CodexAppServerTransportError>()(
  "CodexAppServerTransportError",
  {
    operation: CodexAppServerTransportOperation,
    pid: Schema.optionalKey(Schema.Int),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Codex App Server transport operation '${this.operation}' failed.`;
  }
}

export class CodexAppServerInputStreamEndedError extends Schema.TaggedError<CodexAppServerInputStreamEndedError>()(
  "CodexAppServerInputStreamEndedError",
  {},
) {
  override get message() {
    return "Codex App Server input stream ended.";
  }
}

export class CodexAppServerRequestError extends Schema.TaggedError<CodexAppServerRequestError>()(
  "CodexAppServerRequestError",
  {
    code: Schema.Number,
    errorMessage: Schema.String,
    data: Schema.optional(Schema.Unknown),
    method: Schema.optionalKey(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
    operation: Schema.optionalKey(CodexAppServerRequestOperation),
    issueCount: Schema.optionalKey(Schema.Number),
    issueKinds: Schema.optionalKey(Schema.Array(CodexAppServerSchemaIssueKind)),
    maximumPathDepth: Schema.optionalKey(Schema.Number),
    payloadKind: Schema.optionalKey(CodexAppServerPayloadKind),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    return this.errorMessage;
  }

  static fromProtocolError(
    error: CodexAppServerProtocolErrorPayload,
    method: string,
    requestId: string,
  ) {
    return new CodexAppServerRequestError(
      error.data !== undefined
        ? {
            code: error.code,
            errorMessage: error.message,
            data: error.data,
            method,
            requestId,
            operation: "receive-response",
            cause: error,
          }
        : {
            code: error.code,
            errorMessage: error.message,
            method,
            requestId,
            operation: "receive-response",
            cause: error,
          },
    );
  }

  static fromAppServerError(error: CodexAppServerError, method: string) {
    if (Predicate.isTagged(error, "CodexAppServerRequestError")) {
      return error;
    }

    return CodexAppServerRequestError.internalError(
      `Codex App Server request handler failed for method '${method}'`,
      undefined,
      {
        method,
        operation: "handle-request",
        cause: error,
      },
    );
  }

  static methodNotFound(method: string) {
    return new CodexAppServerRequestError({
      code: -32601,
      errorMessage: `Method not found: ${method}`,
    });
  }

  static invalidPayload(
    method: string,
    operation: "decode-payload" | "encode-payload",
    cause: Schema.SchemaError,
  ) {
    const diagnostics = schemaIssueDiagnostics(cause.issue);

    return new CodexAppServerRequestError({
      code: -32602,
      errorMessage: `Invalid payload for method '${method}' during '${operation}'`,
      data: diagnostics,
      method,
      operation,
      ...diagnostics,
      cause,
    });
  }

  static unexpectedPayload<Payload>(
    method: string,
    operation: "decode-payload" | "encode-payload",
    payload: Payload,
  ) {
    const diagnostics = { payloadKind: payloadKind(payload) };

    return new CodexAppServerRequestError({
      code: -32602,
      errorMessage: `Method '${method}' does not accept a payload during '${operation}'`,
      data: diagnostics,
      method,
      operation,
      ...diagnostics,
    });
  }

  static internalError<Data = undefined>(
    message = "Internal error",
    data?: Data,
    diagnostics: CodexAppServerRequestDiagnostics = {},
  ) {
    return new CodexAppServerRequestError(
      data !== undefined
        ? { code: -32603, errorMessage: message, data, ...diagnostics }
        : { code: -32603, errorMessage: message, ...diagnostics },
    );
  }

  static overloaded<Data = undefined>(message = "Server overloaded; retry later.", data?: Data) {
    return new CodexAppServerRequestError(
      data !== undefined
        ? { code: -32001, errorMessage: message, data }
        : { code: -32001, errorMessage: message },
    );
  }

  toProtocolError(): CodexAppServerProtocolErrorPayload {
    return this.data !== undefined
      ? { code: this.code, message: this.errorMessage, data: this.data }
      : { code: this.code, message: this.errorMessage };
  }
}

export const CodexAppServerError = Schema.Union([
  CodexAppServerRequestError,
  CodexAppServerSpawnError,
  CodexAppServerProcessExitedError,
  CodexAppServerProtocolParseError,
  CodexAppServerTransportError,
  CodexAppServerInputStreamEndedError,
]);

export type CodexAppServerError = typeof CodexAppServerError.Type;
