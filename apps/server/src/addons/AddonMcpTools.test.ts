import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import { vi } from "vite-plus/test";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AddonHost } from "./AddonHost.ts";
import { services, setup, type SetupOptions } from "./AddonHost.testkit.ts";

/**
 * The deploy-watcher fixture's status API, which it reaches at `?branch=…` with no endpoint set.
 * Every other request goes out, since the MCP test client uses `fetch` too.
 */
const fakeStatusApi = (status: { readonly ok: boolean; readonly label: string }) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const sent: Array<string> = [];
      const realFetch = globalThis.fetch;

      vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);

        // @effect-diagnostics-next-line globalFetch:off
        if (!target.startsWith("?")) return realFetch(url, init);
        sent.push(target);

        return new Response(JSON.stringify(status));
      });

      return sent;
    }),
    () => Effect.sync(() => vi.unstubAllGlobals()),
  );

const environmentId = EnvironmentId.make("environment");
const supervisedThreadId = ThreadId.make("thread:supervised");

const threadScope = (
  token: string,
  threadId: ThreadId,
): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: token,
  thread: {
    threadId,
    providerSessionId: token,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const threadScopes = new Map([
  ["fullAccess", threadScope("fullAccess", ThreadId.make("thread:full-access"))],
  ["supervised", threadScope("supervised", supervisedThreadId)],
]);

const readOnlyClient: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "readOnlyClient",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access: "read-only" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
  getThreadShell: (threadId) =>
    Effect.succeed(
      liveThreadShell(threadId, {
        runtimeMode: threadId === supervisedThreadId ? "approval-required" : "full-access",
      }),
    ),
});

interface ToolResult {
  readonly isError?: boolean;
  readonly content: ReadonlyArray<{ readonly text: string }>;
}

interface RpcBody {
  readonly result?: {
    readonly tools?: ReadonlyArray<{
      readonly name: string;
      readonly inputSchema: Schema.JsonObject;
      readonly annotations?: { readonly readOnlyHint?: boolean };
    }>;
  } & Partial<ToolResult>;
  readonly error?: { readonly code: number; readonly message: string };
}

/** An MCP server over HTTP carrying only add-on tools, from a host loaded with `options`. */
const serve = Effect.fn("serve")(function* (options: SetupOptions) {
  const { host, settings } = yield* setup(options);

  yield* HttpRouter.serve(
    McpHttpServer.layerMcpTransport(McpHttpServer.layerAddonTools).pipe(
      Layer.provide(Layer.succeed(AddonHost, host)),
      Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
      Layer.provide(threads),
      Layer.provide(
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({
          resolve: (token) => Effect.succeed(threadScopes.get(token)),
        }),
      ),
      Layer.provide(
        Layer.succeed(McpHttpServer.McpClientAuthenticator)({
          authenticate: (request) =>
            Effect.succeed(
              request.headers.authorization === "Bearer readOnlyClient"
                ? readOnlyClient
                : undefined,
            ),
        }),
      ),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const httpClient = yield* HttpClient.HttpClient;

  return (token: string) =>
    Effect.gen(function* () {
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };

      const initialize = yield* httpClient
        .post("/mcp", {
          headers,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        })
        .pipe(Effect.orDie);

      const rpc = (method: string, params: Schema.JsonObject) =>
        httpClient
          .post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          })
          .pipe(
            Effect.flatMap((response) => response.json),
            // SAFETY: the MCP endpoint answers JSON-RPC requests with a body of this shape.
            Effect.map((body) => body as RpcBody),
            Effect.orDie,
          );

      return {
        list: rpc("tools/list", {}).pipe(Effect.map((body) => body.result?.tools ?? [])),
        call: (name: string, args: Schema.JsonObject) =>
          rpc("tools/call", { name, arguments: args }),
      };
    });
});

it.effect("lists add-on ops with mcp as namespaced tools and calls them", () =>
  Effect.gen(function* () {
    const sent = yield* fakeStatusApi({ ok: true, label: "Deployed" });
    const connect = yield* serve({ files: ["deploy-watcher", "write-op"] });
    const agent = yield* connect("fullAccess");

    const tools = yield* agent.list;
    expect(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])).toEqual([
      ["addon_deploy_watcher_getStatus", true],
      ["addon_deploy_watcher_recheck", false],
    ]);
    expect(tools[0]?.inputSchema).toMatchObject({
      type: "object",
      properties: { branch: { type: "string" } },
    });

    expect(
      (yield* agent.call("addon_deploy_watcher_getStatus", { branch: "main" })).result,
    ).toEqual({
      isError: false,
      content: [{ type: "text", text: "null" }],
    });
    expect((yield* agent.call("addon_deploy_watcher_recheck", { branch: "main" })).result).toEqual({
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ ok: true, label: "Deployed" }) }],
    });
    expect(sent).toHaveLength(1);
    expect(
      (yield* agent.call("addon_deploy_watcher_getStatus", { branch: "main" })).result?.content,
    ).toEqual([{ type: "text", text: JSON.stringify({ ok: true, label: "Deployed" }) }]);
  }).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, services)), Effect.scoped),
);

it.effect("refuses write tools below the ceiling and still serves reads there", () =>
  Effect.gen(function* () {
    const sent = yield* fakeStatusApi({ ok: true, label: "Deployed" });
    const connect = yield* serve({ files: ["deploy-watcher"] });

    for (const token of ["supervised", "readOnlyClient"]) {
      const agent = yield* connect(token);

      const refused = (yield* agent.call("addon_deploy_watcher_recheck", { branch: "main" }))
        .result;

      expect(refused?.isError).toBe(true);
      expect(refused?.content?.[0]?.text).toMatch(/access/);
      expect(
        (yield* agent.call("addon_deploy_watcher_getStatus", { branch: "main" })).result?.isError,
      ).toBeFalsy();
    }

    expect(sent).toEqual([]);
  }).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, services)), Effect.scoped),
);

it.effect("reports op failures as tool errors and owns only addon_ names it lists", () =>
  Effect.gen(function* () {
    const connect = yield* serve({ files: ["deploy-watcher"] });
    const agent = yield* connect("fullAccess");

    for (const args of [{}, { branch: 1 }, { branch: null }]) {
      const invalid = (yield* agent.call("addon_deploy_watcher_getStatus", args)).result;

      expect(invalid?.isError).toBe(true);
      expect(invalid?.content?.[0]?.text.length).toBeGreaterThan(0);
    }

    for (const name of [
      "nope",
      "addon_",
      "addon_nobody_getStatus",
      " addon_deploy_watcher_getStatus",
      "addon_deploy_watcher_getStatus ",
    ]) {
      expect((yield* agent.call(name, {})).error?.code).toBe(-32602);
    }
  }).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, services)), Effect.scoped),
);

it.effect("lists no add-on tools while add-ons are off", () =>
  Effect.gen(function* () {
    const connect = yield* serve({ enabled: false, files: ["deploy-watcher"] });
    const agent = yield* connect("fullAccess");

    expect(yield* agent.list).toEqual([]);
    expect(
      (yield* agent.call("addon_deploy_watcher_getStatus", { branch: "main" })).error?.code,
    ).toBe(-32602);
  }).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, services)), Effect.scoped),
);
