/// <reference lib="dom" />
import { GitManagerError, type GitResolvePullRequestResult } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Schema from "effect/Schema";

import {
  rpcExitFrame,
  rpcFailReason,
  rpcFailureExit,
  rpcSuccessExit,
  type RpcWireJson,
} from "./rpc-wire.ts";
import { test, WEB } from "./t3.ts";

// The page fills in the request's own `cwd`.
const { cause: _cause, ...dirtyCheckoutError } = Schema.encodeSync(GitManagerError)(
  new GitManagerError({
    operation: "preparePullRequestThread",
    cwd: "",
    detail:
      "This repository has uncommitted changes. Commit or stash them before checking out pull request #42 here, or check it out in its own folder.",
  }),
);

test(
  "A failed local checkout does not show its error on another pull request",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await browser.setViewport({ width: 1280, height: 800 });
    await browser.addInitScript(
      ({ exitFrame, successExit, failureExit, failReason, gitError }) => {
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: {
            _tag: string;
            id: string;
            tag: string;
            payload: { cwd: string; reference: string };
          } | null = typeof data === "string" ? JSON.parse(data) : null;

          if (request?._tag !== "Request") return send.call(this, data);

          const reply = (exit: RpcWireJson | { readonly value: GitResolvePullRequestResult }) =>
            queueMicrotask(() =>
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({ ...exitFrame, requestId: request.id, exit }),
                }),
              ),
            );

          if (request.tag === "git.resolvePullRequest") {
            const number = Number(request.payload.reference.replace(/^#/, ""));

            const value: GitResolvePullRequestResult = {
              pullRequest: {
                number,
                title: number === 42 ? "Update the release notes" : "Fix the status badge",
                url: `https://github.com/example/demo/pull/${number}`,
                baseBranch: "main",
                headBranch: `change-${number}`,
                state: "open",
              },
            };

            reply({ ...successExit, value });

            return;
          }

          if (request.tag === "git.preparePullRequestThread") {
            reply({
              ...failureExit,
              cause: [{ ...failReason, error: { ...gitError, cwd: request.payload.cwd } }],
            });

            return;
          }

          return send.call(this, data);
        };
      },
      {
        exitFrame: rpcExitFrame(),
        successExit: rpcSuccessExit(),
        failureExit: rpcFailureExit([]),
        failReason: rpcFailReason(),
        gitError: dirtyCheckoutError,
      },
    );

    await t3.open("/");
    await browser
      .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible')
      .first()
      .click();
    await screen.getByPlaceholder("Search refs...").fill("#42");
    const checkoutLabel = /Checkout (?:pull|change) request/i;
    await screen.getByRole("option", checkoutLabel).tap();

    const dialog = screen.getByRole("dialog", checkoutLabel);
    await dialog.getByText("Update the release notes", { exact: true }).waitFor();
    await dialog.getByRole("button", "Local", { exact: true }).tap();
    const previousError = dialog.getByText(/before checking out pull request #42 here/);
    await previousError.waitFor();
    await dialog.getByRole("textbox").fill("#43");
    await dialog.getByText("Fix the status badge", { exact: true }).waitFor();
    await app.screenshot("second-pull-request");
    expect(
      await previousError.isVisible(),
      "The second pull request does not display the first checkout error",
    ).toBe(false);
  },
);
