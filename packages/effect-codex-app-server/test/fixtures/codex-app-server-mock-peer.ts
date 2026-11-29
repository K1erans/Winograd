import * as NodeOS from "node:os";
import * as Schema from "effect/Schema";

const JsonRpcId = Schema.Union([Schema.Number, Schema.String]);

const MockPeerMessage = Schema.Struct({
  id: Schema.optional(JsonRpcId),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Json),
});

type MockPeerMessage = typeof MockPeerMessage.Type;

const NotifyThenRespondParams = Schema.Struct({
  notification: Schema.Json,
});

const decodeMockPeerMessage = Schema.decodeUnknownSync(Schema.fromJsonString(MockPeerMessage));
const decodeNotifyThenRespondParams = Schema.decodeUnknownSync(NotifyThenRespondParams);

let nextServerRequestId = 10_000;
let pendingSkillsListRequestId: number | string | null = null;
let pendingUserInputRequestId: number | null = null;

const writeMessage = (message: Schema.Json) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const respond = (id: number | string, result: Schema.Json) => {
  writeMessage({ id, result });
};

const respondError = (id: number | string, code: number, message: string) => {
  writeMessage({
    id,
    error: {
      code,
      message,
    },
  });
};

const sendRequest = (method: string, params: Schema.Json) => {
  const id = nextServerRequestId++;
  writeMessage({ id, method, params });

  return id;
};

const handleMethod = (message: MockPeerMessage) => {
  const { id, method } = message;

  if (method === undefined) {
    return;
  }

  switch (method) {
    case "initialize": {
      if (id === undefined) {
        return;
      }

      // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone mock peer process has no Effect runtime.
      const platform = NodeOS.platform();
      const stderrBytes = Number(process.env.CODEX_APP_SERVER_TEST_STDERR_BYTES ?? 0);

      if (Number.isFinite(stderrBytes) && stderrBytes > 0) {
        process.stderr.write("x".repeat(stderrBytes), () => {
          respond(id, {
            userAgent: "mock-codex-app-server",
            codexHome: process.cwd(),
            platformFamily: platform === "win32" ? "windows" : "unix",
            platformOs: platform === "darwin" ? "macos" : platform,
          });
        });

        return;
      }

      respond(id, {
        userAgent: "mock-codex-app-server",
        codexHome: process.cwd(),
        platformFamily: platform === "win32" ? "windows" : "unix",
        platformOs: platform === "darwin" ? "macos" : platform,
      });

      return;
    }

    case "initialized": {
      writeMessage({
        method: "item/agentMessage/delta",
        params: {
          delta: "Mock server is ready.",
          itemId: "item-1",
          threadId: "thread-1",
          turnId: "turn-1",
        },
      });

      return;
    }

    case "account/read": {
      if (id === undefined) {
        return;
      }

      respond(id, {
        account: {
          type: "chatgpt",
          email: "mock@example.com",
          planType: "plus",
        },
        requiresOpenaiAuth: false,
      });

      return;
    }

    case "skills/list": {
      if (id === undefined) {
        return;
      }

      pendingSkillsListRequestId = id;
      pendingUserInputRequestId = sendRequest("item/tool/requestUserInput", {
        isBlocking: true,
        itemId: "item-approval-1",
        threadId: "thread-1",
        turnId: "turn-1",
        questions: [
          {
            id: "approved",
            header: "Approve",
            question: "Continue with the mock skills request?",
            options: [
              {
                label: "yes",
                description: "Approve the request",
              },
            ],
          },
        ],
      });

      return;
    }

    case "mock/notifyThenRespond": {
      if (id === undefined) {
        return;
      }

      const params = decodeNotifyThenRespondParams(message.params);
      writeMessage(params.notification);
      respond(id, { answered: true });

      return;
    }

    default: {
      if (id !== undefined) {
        respondError(id, -32601, `Unhandled request: ${method}`);
      }
    }
  }
};

const handleResponse = (message: MockPeerMessage) => {
  if (message.id !== pendingUserInputRequestId) {
    return;
  }

  pendingUserInputRequestId = null;

  respond(pendingSkillsListRequestId!, {
    data: [
      {
        cwd: process.cwd(),
        errors: [],
        skills: [],
      },
    ],
  });
  pendingSkillsListRequestId = null;
};

let remainder = "";

process.stdin.setEncoding("utf8");

process.stdin.on("data", (chunk) => {
  remainder += chunk;
  const lines = remainder.split("\n");
  remainder = lines.pop() ?? "";

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      continue;
    }

    const message = decodeMockPeerMessage(trimmed);

    if (message.method !== undefined) {
      handleMethod(message);
      continue;
    }

    if (message.id !== undefined) {
      handleResponse(message);
    }
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
