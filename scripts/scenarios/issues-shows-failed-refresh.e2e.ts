/// <reference lib="dom" />
import { IssueOperationError, type IssueDetail, type IssueRef } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Schema from "effect/Schema";

import { rpcExitFrame, rpcFailExit, rpcSuccessExit, type RpcWireJson } from "./rpc-wire.ts";
import { test, WEB } from "./t3.ts";

declare global {
  interface Window {
    armIssueRefreshFailure: () => void;
    releaseIssueRefresh: () => void;
  }
}

const rateLimitedExit = rpcFailExit(
  Schema.encodeSync(Schema.toCodecJson(IssueOperationError))(
    new IssueOperationError({
      operation: "detail",
      detail: "GitHub API rate limit exceeded.",
      reason: "rate-limited",
    }),
  ),
);

test(
  "A failed issue refresh tells the reader what went wrong",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await browser.addInitScript(
      ({ exitFrame, successExit, failure }) => {
        let rateLimited = false;
        Object.assign(window, {
          armIssueRefreshFailure: () => {
            rateLimited = true;
          },
        });

        const refresh = new Promise<void>((resolve) => {
          Object.assign(window, { releaseIssueRefresh: () => resolve() });
        });

        // The first issue read succeeds; the refresh then hits GitHub's rate limit.
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: { _tag: string; id: string; tag: string; payload: IssueRef } | null =
            typeof data === "string" ? JSON.parse(data) : null;

          if (request?._tag !== "Request" || request.tag !== "issues.detail")
            return send.call(this, data);

          const reply = (exit: RpcWireJson | { readonly value: IssueDetail }) =>
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({ ...exitFrame, requestId: request.id, exit }),
              }),
            );

          if (rateLimited) {
            void refresh.then(() => reply(failure));

            return;
          }

          const { projectId, tracker, scope, key } = request.payload;

          const detail: IssueDetail = {
            projectId,
            tracker,
            scope,
            key,
            host: "github.com",
            displayKey: "#42",
            projectTitle: "demo",
            title: "Issue before the rate limit",
            body: "The details from the last successful read.",
            url: "https://github.com/example/demo/issues/42",
            author: null,
            state: { category: "open", name: "Open" },
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
            closedAt: null,
            assignees: [],
            labels: [],
            commentCount: 0,
            writable: false,
            capabilities: {
              create: false,
              edit: false,
              comment: false,
              labels: false,
              assignees: false,
              reactions: false,
              templates: false,
              linkedPullRequests: false,
              events: false,
              search: true,
            },
            viewerPermissions: {
              setState: false,
              comment: false,
              edit: false,
              labels: false,
              assignees: false,
            },
            states: [],
            viewer: null,
            comments: [],
            commentsCursor: null,
            events: [],
            linkedPullRequests: [],
          };

          queueMicrotask(() => reply({ ...successExit, value: detail }));
        };
      },
      { exitFrame: rpcExitFrame(), successExit: rpcSuccessExit(), failure: rateLimitedExit },
    );

    await t3.open("/issues?selectedProjectId=demo&tracker=github&scope=example/demo&key=42");
    await screen.getByText("Issue before the rate limit", { exact: true }).waitFor();
    await browser.evaluate(() => {
      window.armIssueRefreshFailure();

      return null;
    });
    await screen.getByRole("button", "Refresh issue", { exact: true }).tap();
    const refreshing = browser.locator('button[aria-label="Refresh issue"]:disabled');
    await refreshing.waitFor();
    await browser.evaluate(() => {
      window.releaseIssueRefresh();

      return null;
    });
    await refreshing.waitFor({ state: "hidden" });
    await app.screenshot("after-failed-refresh");
    await expect(
      screen.getByText("GitHub API rate limit exceeded.", { exact: false }),
    ).toBeVisible();
    await expect(screen.getByText("Issue before the rate limit", { exact: true })).toBeVisible();
  },
);
