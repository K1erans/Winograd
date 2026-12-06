// @effect-diagnostics globalTimers:off - The bridge runs in the client, outside an Effect runtime.
import { MCP_APP_PROTOCOL_VERSION, type McpAppReference } from "@t3tools/shared/mcpApp";
import * as Data from "effect/Data";
import * as Base64 from "effect/encoding/Base64";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_PENDING_REQUESTS = 16;
const TEARDOWN_TIMEOUT_MS = 2000;
const encoder = new TextEncoder();

type JsonRpcId = string | number;

function isJsonObject(value: Schema.Json | undefined): value is Schema.JsonObject {
  return Predicate.isObject(value) && !Array.isArray(value);
}

export type McpAppDisplayMode = "inline" | "fullscreen" | "pip";

export interface McpAppHostContext {
  readonly theme: "light" | "dark";
  readonly styles: { readonly variables: Readonly<Record<string, string>> };
  readonly displayMode: McpAppDisplayMode;
  readonly availableDisplayModes: ReadonlyArray<McpAppDisplayMode>;
  /**
   * `maxHeight` when the host sizes the frame to the app's reported height,
   * `height` when the frame is a fixed box the app must fit (spec
   * "Container Dimensions").
   */
  readonly containerDimensions:
    | { readonly width: number; readonly maxHeight: number }
    | { readonly width: number; readonly height: number };
  readonly platform: "web" | "desktop" | "mobile";
  readonly locale?: string;
  readonly timeZone?: string;
  readonly userAgent?: string;
  readonly deviceCapabilities?: { readonly touch?: boolean; readonly hover?: boolean };
  readonly safeAreaInsets?: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  };
  readonly toolInfo?: { readonly tool: unknown };
}

export type McpAppDownload =
  | {
      readonly _tag: "embedded";
      readonly name: string;
      readonly mimeType: string;
      readonly bytes: Uint8Array;
    }
  | {
      readonly _tag: "link";
      readonly name: string;
      readonly uri: string;
      readonly mimeType?: string;
    };

export const McpAppDownload = Data.taggedEnum<McpAppDownload>();

export function mcpResourceBytes(content: unknown): Uint8Array | undefined {
  if (!Predicate.isObject(content)) return undefined;

  if (Predicate.isString(content.text)) return encoder.encode(content.text);

  if (Predicate.isString(content.blob)) {
    const decoded = Base64.decode(content.blob);

    return Result.isSuccess(decoded) ? decoded.success : undefined;
  }

  return undefined;
}

export interface McpAppCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean | undefined;
  readonly _meta?: unknown;
}

export class McpAppHostRefusal extends Schema.TaggedError<McpAppHostRefusal>()(
  "McpAppHostRefusal",
  { message: Schema.String },
) {}

const isMcpAppHostRefusal = Schema.is(McpAppHostRefusal);

export interface McpAppHostOptions {
  readonly app: McpAppReference;
  readonly hostVersion: string;
  readonly post: (message: unknown) => void;
  readonly hostContext: () => McpAppHostContext;

  readonly callTool: (input: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }) => Promise<McpAppCallToolResult>;
  readonly readResource: (input: { readonly uri: string }) => Promise<unknown>;
  readonly openLink: (url: string) => Promise<void>;
  readonly sendMessage: (text: string) => Promise<void>;
  /** Replaces what this app tells the agent on its next turn; undefined content clears it. */
  readonly updateModelContext: (context: {
    readonly content?: ReadonlyArray<unknown>;
    readonly structuredContent?: Record<string, unknown>;
  }) => Promise<void>;
  readonly requestDisplayMode: (mode: McpAppDisplayMode) => Promise<McpAppDisplayMode>;
  readonly downloadFile: (files: ReadonlyArray<McpAppDownload>) => Promise<void>;
  readonly onRequestTeardown: () => void;
  readonly onSizeChanged: (size: { readonly width?: number; readonly height?: number }) => void;
}

export interface McpAppHost {
  /** Handles one message the app posted; the caller has already checked its source. */
  readonly receive: (data: unknown) => void;
  readonly setToolCall: (call: {
    readonly arguments: unknown;
    readonly result: McpAppCallToolResult | undefined;
  }) => void;
  readonly updateHostContext: () => void;
  /**
   * Asks the app to wrap up before its document goes away (`ui/resource-teardown`),
   * resolving once it answers or after a short timeout, then disposes the host.
   */
  readonly teardown: () => Promise<void>;
  readonly dispose: () => void;
}

function isId(value: unknown): value is JsonRpcId {
  return Predicate.isString(value) || (Predicate.isNumber(value) && Number.isFinite(value));
}

const MCP_CONTENT_BLOCK_STRING_FIELDS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ["text", ["text"]],
  ["image", ["data", "mimeType"]],
  ["audio", ["data", "mimeType"]],
  ["resource_link", ["uri", "name"]],
]);

interface McpContentBlock {
  readonly type: string;
}

function isMcpContentBlock(block: unknown): block is McpContentBlock {
  if (!Predicate.isObject(block) || !Predicate.isString(block.type)) return false;

  if (block.type === "resource") {
    const resource = block.resource;

    return (
      Predicate.isObject(resource) &&
      Predicate.isString(resource.uri) &&
      (Predicate.isString(resource.text) || Predicate.isString(resource.blob))
    );
  }

  const fields = MCP_CONTENT_BLOCK_STRING_FIELDS.get(block.type);

  return fields !== undefined && fields.every((field) => Predicate.isString(block[field]));
}

/**
 * The MCP Apps SDK rejects the whole notification or response over one field it
 * does not accept: null for an absent field (Codex sends `_meta: null`), or a
 * content block MCP does not define, such as an image whose bytes storage stripped.
 */
function normalizeMcpAppToolResult(result: McpAppCallToolResult): McpAppCallToolResult {
  const normalized: Types.Mutable<McpAppCallToolResult> = {
    content: Array.isArray(result.content) ? result.content.filter(isMcpContentBlock) : [],
  };

  if (Predicate.isObject(result.structuredContent)) {
    normalized.structuredContent = result.structuredContent;
  }

  if (result.isError === true) normalized.isError = true;

  if (Predicate.isObject(result._meta)) normalized._meta = result._meta;

  return normalized;
}

const errorMessage = (cause: unknown) =>
  isMcpAppHostRefusal(cause)
    ? cause.message
    : cause instanceof Error && cause.message.trim() !== ""
      ? cause.message
      : "Request failed.";

export function makeMcpAppHost(options: McpAppHostOptions): McpAppHost {
  let initialized = false;
  let disposed = false;

  let toolCall:
    | { readonly arguments: unknown; readonly result: McpAppCallToolResult | undefined }
    | undefined;

  let toolCallSent = false;
  let pending = 0;
  let sentContext: McpAppHostContext | undefined;
  let appDisplayModes: ReadonlyArray<string> | undefined;
  let nextHostRequestId = 0;
  const hostRequests = new Map<string, () => void>();
  let teardown: Promise<void> | undefined;
  let endTeardown: (() => void) | undefined;

  const post = (message: unknown) => {
    if (!disposed) options.post(message);
  };

  const notify = (method: string, params: unknown) => post({ jsonrpc: "2.0", method, params });
  const respond = (id: JsonRpcId, result: unknown) => post({ jsonrpc: "2.0", id, result });

  const fail = (id: JsonRpcId, code: number, message: string) =>
    post({ jsonrpc: "2.0", id, error: { code, message } });

  const sendToolCall = () => {
    if (!initialized || toolCall === undefined || toolCallSent) return;
    toolCallSent = true;
    notify("ui/notifications/tool-input", {
      arguments: Predicate.isObject(toolCall.arguments) ? toolCall.arguments : {},
    });

    if (toolCall.result !== undefined) {
      notify("ui/notifications/tool-result", normalizeMcpAppToolResult(toolCall.result));
    }
  };

  const answer = (id: JsonRpcId, run: () => Promise<unknown>) => {
    if (pending >= MAX_PENDING_REQUESTS) {
      fail(id, -32000, "Too many requests in flight.");

      return;
    }

    pending += 1;
    void run().then(
      (result) => {
        pending -= 1;
        respond(id, result);
      },
      (cause: unknown) => {
        pending -= 1;
        fail(id, -32000, errorMessage(cause));
      },
    );
  };

  const handleRequest = (id: JsonRpcId, method: string, params: Schema.JsonObject) => {
    switch (method) {
      case "ui/initialize": {
        const requested = params.protocolVersion;

        const declared = Predicate.isObject(params.appCapabilities)
          ? params.appCapabilities.availableDisplayModes
          : undefined;

        appDisplayModes = Array.isArray(declared)
          ? declared.filter((mode): mode is string => Predicate.isString(mode))
          : undefined;
        sentContext = options.hostContext();
        respond(id, {
          protocolVersion:
            requested === MCP_APP_PROTOCOL_VERSION ? requested : MCP_APP_PROTOCOL_VERSION,
          hostInfo: { name: "t3-code", version: options.hostVersion },
          hostCapabilities: {
            openLinks: {},
            serverTools: {},
            serverResources: {},
            logging: {},
            message: { text: {} },
            updateModelContext: { text: {}, structuredContent: {} },
            downloadFile: {},
            sandbox: sandboxCapabilities(options.app),
          },
          hostContext: sentContext,
        });

        return;
      }

      case "ping":
        respond(id, {});

        return;
      case "tools/call": {
        const name = params.name;
        const args = params.arguments ?? {};

        if (!Predicate.isString(name) || name.trim() === "" || !Predicate.isObject(args)) {
          fail(id, -32602, "tools/call needs a tool name and object arguments.");

          return;
        }

        // SAFETY: parsed JSON that passed isObject is a plain object (or array) of JSON values.
        const toolArguments = args as Parameters<McpAppHostOptions["callTool"]>[0]["arguments"];

        answer(id, () =>
          options.callTool({ name, arguments: toolArguments }).then(normalizeMcpAppToolResult),
        );

        return;
      }

      case "resources/read": {
        const uri = params.uri;

        if (!Predicate.isString(uri) || uri.trim() === "") {
          fail(id, -32602, "resources/read needs a uri.");

          return;
        }

        answer(id, () => options.readResource({ uri }));

        return;
      }

      case "ui/open-link": {
        const url = params.url;

        if (!Predicate.isString(url) || !/^https?:\/\//i.test(url)) {
          fail(id, -32602, "Only http(s) links can be opened.");

          return;
        }

        answer(id, () => options.openLink(url).then(() => ({})));

        return;
      }

      case "ui/message": {
        // The SDK sends an array of content blocks; the spec text shows one block.
        const blocks = Array.isArray(params.content) ? params.content : [params.content];

        const texts = blocks.map((block) =>
          Predicate.isObject(block) && block.type === "text" && Predicate.isString(block.text)
            ? block.text
            : undefined,
        );

        if (params.role !== "user" || texts.length === 0 || texts.includes(undefined)) {
          fail(id, -32602, "Only text messages from the user role are supported.");

          return;
        }

        const text = texts.join("\n").trim();

        if (text === "") {
          fail(id, -32602, "ui/message needs non-empty text.");

          return;
        }

        answer(id, () => options.sendMessage(text).then(() => ({})));

        return;
      }

      case "ui/request-display-mode": {
        const current = options.hostContext().displayMode;
        const mode = params.mode;

        // A mode the host lacks, or the app did not declare, leaves the
        // current one; the spec has the host answer with whichever applies.
        const hostMode = Predicate.isString(mode)
          ? options.hostContext().availableDisplayModes.find((available) => available === mode)
          : undefined;

        if (
          hostMode === undefined ||
          (appDisplayModes !== undefined && !appDisplayModes.includes(hostMode)) ||
          hostMode === current
        ) {
          respond(id, { mode: current });

          return;
        }

        answer(id, () => options.requestDisplayMode(hostMode).then((result) => ({ mode: result })));

        return;
      }

      case "ui/update-model-context": {
        const content = params.content;
        const structured = params.structuredContent;

        if (
          (content !== undefined && !Array.isArray(content)) ||
          (structured !== undefined && !Predicate.isObject(structured))
        ) {
          fail(
            id,
            -32602,
            "Model context needs content blocks or an object of structured content.",
          );

          return;
        }

        const update: Types.Mutable<Parameters<McpAppHostOptions["updateModelContext"]>[0]> = {};

        if (Array.isArray(content)) update.content = content;

        if (Predicate.isObject(structured)) update.structuredContent = structured;
        answer(id, () => options.updateModelContext(update).then(() => ({})));

        return;
      }

      case "ui/download-file": {
        const files = readDownloads(params.contents);

        if (files === undefined) {
          fail(id, -32602, "ui/download-file needs embedded resources or resource links.");

          return;
        }

        answer(id, () =>
          options.downloadFile(files).then(
            () => ({}),
            (cause: unknown) =>
              isMcpAppHostRefusal(cause) ? { isError: true } : Promise.reject(cause),
          ),
        );

        return;
      }

      default:
        fail(id, -32601, `Method not found: ${method}`);
    }
  };

  const handleNotification = (method: string, params: Schema.JsonObject) => {
    switch (method) {
      case "ui/notifications/initialized": {
        if (initialized) return;
        initialized = true;
        sendToolCall();
        hostHandle.updateHostContext();

        return;
      }

      case "ui/notifications/size-changed": {
        const width = Predicate.isNumber(params.width) ? params.width : undefined;
        const height = Predicate.isNumber(params.height) ? params.height : undefined;

        if (width !== undefined || height !== undefined) {
          const size: Types.Mutable<Parameters<McpAppHostOptions["onSizeChanged"]>[0]> = {};

          if (width !== undefined) size.width = width;

          if (height !== undefined) size.height = height;
          options.onSizeChanged(size);
        }

        return;
      }

      case "ui/notifications/request-teardown":
        options.onRequestTeardown();

        return;
      default:
    }
  };

  const handleResponse = (id: JsonRpcId) => {
    const settle = hostRequests.get(String(id));

    if (settle === undefined) return;
    hostRequests.delete(String(id));
    settle();
  };

  const hostHandle: McpAppHost = {
    receive: (data) => {
      if (disposed || !Predicate.isObject(data) || data.jsonrpc !== "2.0") return;
      const requestId = isId(data.id) && Predicate.isString(data.method) ? data.id : undefined;
      let json: string | undefined;

      try {
        json = JSON.stringify(data);
      } catch {
        json = undefined;
      }

      if (json === undefined) {
        if (requestId !== undefined) fail(requestId, -32602, "Params must be JSON.");

        return;
      }

      if (encoder.encode(json).byteLength > MAX_MESSAGE_BYTES) {
        if (requestId !== undefined) fail(requestId, -32600, "Message too large.");

        return;
      }

      const method = data.method;

      if (!Predicate.isString(method)) {
        if (isId(data.id) && ("result" in data || "error" in data)) handleResponse(data.id);

        return;
      }

      // postMessage keeps undefined, which the RPC's JSON codec rejects; pass on the JSON form.
      const { params: jsonParams }: { params?: Schema.Json } = JSON.parse(json);
      // Array params carry none of the named fields the handlers read.
      const params = isJsonObject(jsonParams) ? jsonParams : {};

      if (isId(data.id)) handleRequest(data.id, method, params);
      else handleNotification(method, params);
    },
    setToolCall: (call) => {
      // A running call has no result yet; only its completion may replace it.
      if (toolCall === undefined || !toolCallSent) {
        if (toolCall?.result === undefined) toolCall = call;
        sendToolCall();

        return;
      }

      if (toolCall.result !== undefined || call.result === undefined) return;
      // The app already has this call's input; it only needs the result.
      toolCall = { arguments: toolCall.arguments, result: call.result };
      notify("ui/notifications/tool-result", normalizeMcpAppToolResult(call.result));
    },
    updateHostContext: () => {
      // The spec forbids messages before the app finishes initializing; it
      // reads the then-current context from the initialize response anyway.
      if (!initialized || sentContext === undefined) return;
      const next = options.hostContext();

      const changes: Partial<
        Record<keyof McpAppHostContext, McpAppHostContext[keyof McpAppHostContext]>
      > = {};

      // SAFETY: `next` is a McpAppHostContext object, so its own keys are its declared fields.
      for (const key of Object.keys(next) as Array<keyof McpAppHostContext>) {
        if (JSON.stringify(next[key]) !== JSON.stringify(sentContext[key])) {
          changes[key] = next[key];
        }
      }

      sentContext = next;

      if (Object.keys(changes).length > 0) {
        notify("ui/notifications/host-context-changed", changes);
      }
    },
    teardown: () =>
      (teardown ??= new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const id = `t3-host-${nextHostRequestId++}`;
        endTeardown = () => {
          clearTimeout(timer);
          hostRequests.delete(id);
          endTeardown = undefined;
          disposed = true;
          resolve();
        };

        // Before initialization the app has nothing to save and may not be
        // listening; the spec only asks for teardown after it.
        if (disposed || !initialized) {
          endTeardown();

          return;
        }

        hostRequests.set(id, endTeardown);
        timer = setTimeout(endTeardown, TEARDOWN_TIMEOUT_MS);
        post({ jsonrpc: "2.0", id, method: "ui/resource-teardown", params: {} });
      })),
    dispose: () => {
      disposed = true;

      // A disposed host drops the app's replies, so nothing else would end their waits.
      for (const finish of [...hostRequests.values()]) finish();
      hostRequests.clear();
    },
  };

  return hostHandle;
}

const MAX_DOWNLOAD_NAME = 200;

function downloadName(uri: Schema.Json | undefined, name: Schema.Json | undefined): string {
  const raw =
    Predicate.isString(name) && name.trim() !== ""
      ? name
      : Predicate.isString(uri)
        ? (uri.split(/[?#]/, 1)[0]?.split("/").findLast(Boolean) ?? "download")
        : "download";

  let safe = "";

  for (const char of raw) {
    const next = /[\\/:*?"<>|]/.test(char) || char.charCodeAt(0) < 32 ? "-" : char;

    if (safe.length + next.length > MAX_DOWNLOAD_NAME) break;
    safe += next;
  }

  return safe || "download";
}

function readDownloads(
  contents: Schema.Json | undefined,
): ReadonlyArray<McpAppDownload> | undefined {
  if (!Array.isArray(contents) || contents.length === 0) return undefined;
  const files: Array<McpAppDownload> = [];

  for (const entry of contents) {
    if (!isJsonObject(entry)) return undefined;

    if (entry.type === "resource" && isJsonObject(entry.resource)) {
      const resource = entry.resource;
      const bytes = mcpResourceBytes(resource);

      if (bytes === undefined) return undefined;
      files.push(
        McpAppDownload.embedded({
          name: downloadName(resource.uri, resource.name),
          mimeType: Predicate.isString(resource.mimeType)
            ? resource.mimeType
            : "application/octet-stream",
          bytes,
        }),
      );
    } else if (entry.type === "resource_link" && Predicate.isString(entry.uri)) {
      files.push(
        Predicate.isString(entry.mimeType)
          ? McpAppDownload.link({
              name: downloadName(entry.uri, entry.name),
              uri: entry.uri,
              mimeType: entry.mimeType,
            })
          : McpAppDownload.link({ name: downloadName(entry.uri, entry.name), uri: entry.uri }),
      );
    } else {
      return undefined;
    }
  }

  return files;
}

function sandboxCapabilities(app: McpAppReference) {
  const sandbox: Types.Mutable<Pick<McpAppReference, "csp" | "permissions">> = {};

  if (app.csp !== undefined) sandbox.csp = app.csp;

  if (app.permissions !== undefined) sandbox.permissions = app.permissions;

  return sandbox;
}

export function mcpAppStyleVariables(theme: Readonly<Record<string, string>>) {
  const pick = (name: string) => theme[name];

  const pairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ["--color-background-primary", pick("--background")],
    ["--color-background-secondary", pick("--card")],
    ["--color-background-tertiary", pick("--muted")],
    ["--color-background-inverse", pick("--foreground")],
    ["--color-background-info", pick("--info")],
    ["--color-background-danger", pick("--destructive-surface")],
    ["--color-background-warning", pick("--warning-surface")],
    ["--color-text-primary", pick("--foreground")],
    ["--color-text-secondary", pick("--muted-foreground")],
    ["--color-text-tertiary", pick("--muted-foreground")],
    ["--color-text-inverse", pick("--background")],
    ["--color-text-info", pick("--info-foreground")],
    ["--color-text-danger", pick("--destructive-foreground")],
    ["--color-text-success", pick("--success-foreground")],
    ["--color-text-warning", pick("--warning-foreground")],
    ["--color-border-primary", pick("--border")],
    ["--color-border-secondary", pick("--input")],
    ["--color-border-danger", pick("--destructive")],
    ["--color-ring-primary", pick("--ring")],
    ["--font-sans", pick("--font-sans")],
    ["--font-mono", pick("--font-mono")],
    ["--border-radius-md", pick("--radius")],
  ];

  const variables: Record<string, string> = {};

  for (const [name, value] of pairs) {
    if (value !== undefined && value !== "") variables[name] = value;
  }

  return variables;
}
