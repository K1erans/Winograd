// Add-on ops that declare `mcp`, offered to agents as MCP tools with the same access checks as built-in tools.
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { AddonHost } from "./AddonHost.ts";

type ToolArguments = NonNullable<(typeof McpSchema.CallTool.payloadSchema.Type)["arguments"]>;

const textResult = (text: string, isError: boolean) =>
  new McpSchema.CallToolResult({ isError, content: [{ type: "text", text }] });

const make = Effect.fn("AddonMcpTools.make")(function* (host: AddonHost["Service"]) {
  const threads = yield* ThreadManagement.ThreadManagementService;

  const call = Effect.fn("AddonMcpTools.call")(function* (name: string, payload: ToolArguments) {
    yield* Effect.annotateCurrentSpan("mcp.tool.name", name);
    const tool = (yield* host.mcpTools).find((candidate) => candidate.name === name);

    if (tool === undefined) return yield* new Cause.NoSuchElementError();

    return yield* McpToolAccess.checkDynamicTool(tool.access, name).pipe(
      Effect.andThen(
        host.callOp(
          { addonId: tool.addonId, op: tool.op, input: payload },
          { canWrite: tool.access === "write" },
        ),
      ),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      Effect.match({
        onFailure: (error) => textResult(error.message, true),
        onSuccess: (result) => textResult(JSON.stringify(result), false),
      }),
    );
  });

  return {
    owns: (name: string) => name.startsWith("addon_"),
    list: Effect.map(host.mcpTools, (tools) =>
      tools.map(
        (tool) =>
          new McpSchema.Tool({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputJsonSchema,
            annotations: { readOnlyHint: tool.access === "read" },
          }),
      ),
    ),
    call,
  };
});

/** The tool source for `McpServer.toolSource`; none where the server runs without add-ons. */
export const source = Effect.flatMap(Effect.serviceOption(AddonHost), (host) =>
  Option.isNone(host) ? Effect.succeedNone : Effect.asSome(make(host.value)),
);
