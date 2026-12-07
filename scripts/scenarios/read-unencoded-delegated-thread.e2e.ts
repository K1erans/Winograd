import { CommandId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { T3_HOME } from "../e2e.config.ts";
import { ScenarioError } from "./shell.ts";
import { createState, rpcClient, runPromise, test, WEB } from "./t3.ts";

interface McpMessage {
  readonly id?: number;
  readonly method: string;
  readonly params?: Schema.Json;
}

const readOverMcp = Effect.fn("scenario.readOverMcp")(function* (
  baseUrl: string,
  threadId: string,
) {
  const { cli } = createState(T3_HOME);

  const { stdout } = yield* cli([
    "auth",
    "session",
    "issue",
    "--subject",
    "mcp-client",
    "--scope",
    "orchestration:read",
    "--token-only",
  ]);

  const client = yield* HttpClient.HttpClient;
  let sessionId: string | null = null;

  const send = Effect.fnUntraced(function* (message: McpMessage) {
    const request = HttpClientRequest.post(`${baseUrl}/mcp`).pipe(
      HttpClientRequest.setHeaders({
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${stdout.trim()}`,
      }),
      HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message }),
    );

    const response = yield* client.execute(
      sessionId === null
        ? request
        : request.pipe(HttpClientRequest.setHeader("mcp-session-id", sessionId)),
    );

    sessionId = response.headers["mcp-session-id"] ?? sessionId;
    const body = yield* response.text;

    if (response.status >= 300) {
      return yield* new ScenarioError({ message: `MCP ${response.status}: ${body}` });
    }

    return body;
  });

  yield* send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "scenario", version: "1" },
    },
  });
  yield* send({ method: "notifications/initialized" });

  return yield* send({
    id: 2,
    method: "tools/call",
    params: { name: "t3_thread_read", arguments: { threadId } },
  });
}, Effect.provide(FetchHttpClient.layer));

test("MCP reads a delegated thread copied with raw colons", WEB, async ({ t3, app }) => {
  const project = await t3.project("delegated-read");
  const raw = "thread:delegated-task:command:mcp:scenario:delegate-task:1";

  const encoded = ThreadId.make(
    `thread:delegated-task:${encodeURIComponent("command:mcp:scenario:delegate-task:1")}`,
  );

  await runPromise(
    Effect.flatMap(rpcClient(T3_HOME, app.baseUrl ?? ""), (client) =>
      Effect.gen(function* () {
        const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
        const projectId = projects.find((entry) => entry.workspaceRoot === project)?.id;

        if (!projectId) throw new Error("The scenario project was not found.");
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.create",
          commandId: CommandId.make("scenario:delegated-read"),
          threadId: encoded,
          projectId,
          title: "Delegated read target",
          createdBy: "user",
          creationSource: "web",
          modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
      }),
    ).pipe(Effect.scoped),
  );
  const result = await runPromise(readOverMcp(app.baseUrl ?? "", raw));
  expect(result).toContain("Delegated read target");
});
