/// <reference lib="dom" />
import { GitManagerError } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Schema from "effect/Schema";

import { rpcExitFrame, rpcFailReason, rpcFailureExit } from "./rpc-wire.ts";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

declare global {
  interface Window {
    failedPrCheckout?: {
      readonly started: Promise<void>;
      readonly finish: () => void;
    };
  }
}

// The page fills in the request's own `cwd`.
const { cause: _cause, ...fetchError } = Schema.encodeSync(GitManagerError)(
  new GitManagerError({
    cwd: "",
    operation: "preparePullRequestThread",
    detail: "The pull request branch could not be fetched.",
  }),
);

test(
  "A prompt submitted during a failed pull request checkout stays in the composer",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", {
      "t3.json": JSON.stringify({ defaultThreadEnvMode: "local" }),
    });

    await runPromise(
      run("git", ["remote", "add", "origin", "https://github.com/example/demo.git"], {
        cwd: project,
      }),
    );

    await browser.addInitScript(
      ({ exitFrame, failureExit, failReason, gitError }) => {
        const started = Promise.withResolvers<void>();
        const failure = Promise.withResolvers<void>();
        window.failedPrCheckout = { started: started.promise, finish: failure.resolve };

        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: {
            _tag: string;
            tag: string;
            id: string;
            payload: { cwd: string };
          } | null = typeof data === "string" ? JSON.parse(data) : null;

          if (request?._tag !== "Request" || request.tag !== "git.preparePullRequestThread") {
            return send.call(this, data);
          }

          started.resolve();
          void failure.promise.then(() => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  ...exitFrame,
                  requestId: request.id,
                  exit: {
                    ...failureExit,
                    cause: [{ ...failReason, error: { ...gitError, cwd: request.payload.cwd } }],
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
        gitError: fetchError,
      },
    );

    await t3.open("/new?pr=example/demo/42");
    await screen.getByRole("button", "Check out", { exact: true }).tap();
    const composer = screen.getByRole("textbox");
    const prompt = "Explain the pull request changes";
    await composer.fill(prompt);
    await browser.evaluate(async () => {
      await window.failedPrCheckout?.started;

      return null;
    });
    await composer.press("Enter");
    await browser.evaluate(() => {
      window.failedPrCheckout?.finish();

      return null;
    });
    await screen
      .getByText("Could not prepare the pull request checkout", { exact: true })
      .waitFor();
    await app.screenshot("failed-checkout");
    await expect(composer).toContainText(prompt, { timeout: 3000 });
  },
);
