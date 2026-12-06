/// <reference lib="dom" />
import { CommandId, OrchestrationV2ThreadLaunchError, ProjectId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Schema from "effect/Schema";

import { rpcExitFrame, rpcFailReason, rpcFailureExit } from "./rpc-wire.ts";
import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    firstModelStartFailure?: Promise<() => void>;
  }
}

// The page fills in the request's own command and project ids.
const {
  cause: _cause,
  threadIdTaken: _threadIdTaken,
  ...launchError
} = Schema.encodeSync(OrchestrationV2ThreadLaunchError)(
  new OrchestrationV2ThreadLaunchError({
    commandId: CommandId.make("pending-command"),
    projectId: ProjectId.make("pending-project"),
    message: "First comparison launch outcome unknown.",
  }),
);

test(
  "A late model start failure leaves a different prompt sendable",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Project work", messages: ["Start"] });
    await browser.addInitScript(
      ({ exitFrame, failureExit, failReason, error }) => {
        const pending = Promise.withResolvers<() => void>();
        window.firstModelStartFailure = pending.promise;
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (this: WebSocket, data) {
          if (typeof data !== "string") return send.call(this, data);

          const request: {
            _tag?: string;
            tag?: string;
            id?: string;
            payload?: {
              commandId: string;
              projectId: string;
              modelSelection?: { model: string };
              initialMessage?: { text: string };
            };
          } = JSON.parse(data);

          const payload = request.payload;

          if (
            request._tag !== "Request" ||
            request.tag !== "orchestration.launchThread" ||
            payload?.modelSelection?.model !== "showcase" ||
            payload.initialMessage?.text !== "First comparison"
          ) {
            return send.call(this, data);
          }

          // Report the older request's failure after the newer request actually starts on the server.
          WebSocket.prototype.send = send;
          pending.resolve(() => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  ...exitFrame,
                  requestId: request.id,
                  exit: {
                    ...failureExit,
                    cause: [
                      {
                        ...failReason,
                        error: {
                          ...error,
                          commandId: payload.commandId,
                          projectId: payload.projectId,
                        },
                      },
                    ],
                  },
                }),
              }),
            );
          });
        };
      },
      {
        exitFrame: rpcExitFrame(),
        failureExit: rpcFailureExit([]),
        failReason: rpcFailReason(),
        error: launchError,
      },
    );

    await t3.open(thread);
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    const picker = browser.locator("[data-chat-provider-model-picker]");
    await picker.tap();
    await screen.getByPlaceholder("Search models...").fill("Multi turn");
    await browser.keyboard.down("Shift");
    await screen.getByRole("option", /^Multi turn/).tap();
    await browser.keyboard.up("Shift");
    await browser.keyboard.press("Escape");

    const composer = screen.getByRole("textbox");

    const send = async (prompt: string) => {
      await composer.fill(prompt);
      await composer.press("Enter");
    };

    await send("First comparison");
    await browser.evaluate(() => window.firstModelStartFailure!.then(() => null));
    await send("Second comparison");
    await screen.getByText("Started 2 threads in background", { exact: true }).waitFor();

    await browser.evaluate(async () => {
      const fail = await window.firstModelStartFailure!;
      fail();

      return null;
    });
    await screen.getByText("First comparison launch outcome unknown.", { exact: true }).waitFor();
    await send("Third comparison");
    const thirdThreads = screen.getByRole("button", /^Third comparison(?:,|$)/);
    await thirdThreads.first().waitFor();
    await app.screenshot("third-comparison-threads");
    await expect.poll(() => thirdThreads.count()).toBe(2);
  },
);
