/// <reference lib="dom" />
import { IssueOperationError, type IssueListResult } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Schema from "effect/Schema";

import { rpcExitFrame, rpcFailExit, rpcSuccessExit, type RpcWireJson } from "./rpc-wire.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { createState, test, WEB } from "./t3.ts";

declare global {
  interface Window {
    armIssuesRefresh: () => void;
    releaseSlowIssuesRead: () => void;
  }
}

const linkedListFailure = rpcFailExit(
  Schema.encodeSync(Schema.toCodecJson(IssueOperationError))(
    new IssueOperationError({
      operation: "list",
      detail: "The linked environment could not list issues.",
    }),
  ),
);

test(
  "Retrying a failed environment keeps the Issues refresh already in progress",
  WEB,
  async ({ t3, app, screen, browser }) => {
    await t3.project("demo");
    const server = startSecondServer(app.baseUrl ?? "");

    try {
      const { host, token } = await server.ready;
      await createState(SECOND_HOME).state.project("remote-demo");
      await browser.addInitScript(
        ({ remoteHost, exitFrame, successExit, failure }) => {
          const { promise: slowRead, resolve: release } = Promise.withResolvers<void>();
          let refreshing = false;
          let primaryRefreshStarted = false;
          let remoteRefreshStarted = false;
          Object.assign(window, {
            armIssuesRefresh: () => {
              refreshing = true;
            },
            releaseSlowIssuesRead: release,
          });
          const date = "2026-10-01T00:00:00.000Z";
          // SAFETY: "github" is a registered issue tracker kind; page scripts cannot run the brand schema.
          const tracker = "github" as IssueListResult["trackers"][number]["tracker"];

          const list = (title: string, remote: boolean): IssueListResult => {
            const key = remote ? "2" : "1";

            return {
              entries: [
                {
                  tracker,
                  host: "github.com",
                  scope: "example/demo",
                  key,
                  displayKey: "#" + key,
                  title,
                  // SAFETY: Both projects are created under these ids before the page loads.
                  projectId: (remote
                    ? "remote-demo"
                    : "demo") as IssueListResult["entries"][number]["projectId"],
                  projectTitle: remote ? "remote-demo" : "demo",
                  url: "https://github.com/example/demo/issues/" + key,
                  author: null,
                  state: { category: "open", name: "Open" },
                  createdAt: date,
                  updatedAt: date,
                  closedAt: null,
                  assignees: [],
                  labels: [],
                  commentCount: 0,
                },
              ],
              errors: [],
              nextCursors: {},
              viewers: {},
              trackers: [
                {
                  tracker,
                  host: "github.com",
                  projectCount: 1,
                  capabilities: null,
                  configured: true,
                  detail: null,
                },
              ],
            };
          };

          const send = WebSocket.prototype.send;
          WebSocket.prototype.send = function (data) {
            const request: { _tag: string; id: string; tag: string } | null =
              typeof data === "string" ? JSON.parse(data) : null;

            if (request?._tag !== "Request" || request.tag !== "issues.list")
              return send.call(this, data);
            const remote = new URL(this.url).host === remoteHost;

            const reply = (exit: RpcWireJson | { readonly value: IssueListResult }) =>
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({ ...exitFrame, requestId: request.id, exit }),
                }),
              );

            const success = (title: string) =>
              reply({ ...successExit, value: list(title, remote) });

            if (!refreshing) {
              queueMicrotask(() =>
                success(remote ? "Issue from the linked environment" : "Before refresh"),
              );
            } else if (remote && !remoteRefreshStarted) {
              remoteRefreshStarted = true;
              queueMicrotask(() => reply(failure));
            } else if (remote) {
              queueMicrotask(() => success("Issues recovered on the linked environment"));
            } else if (!primaryRefreshStarted) {
              primaryRefreshStarted = true;
              // Only the original slow read is allowed to finish. Restarting it strands its result.
              void slowRead.then(() => success("Updated issue from the slow environment"));
            }
          };
        },
        {
          remoteHost: new URL(host).host,
          exitFrame: rpcExitFrame(),
          successExit: rpcSuccessExit(),
          failure: linkedListFailure,
        },
      );

      await t3.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor({ timeout: 60_000 });
      await app.open("/issues");

      await screen.getByText("Before refresh", { exact: true }).waitFor({ timeout: 60_000 });
      await screen.getByText("Issue from the linked environment", { exact: true }).waitFor();
      await browser.evaluate(() => {
        window.armIssuesRefresh();

        return null;
      });
      await screen.getByRole("button", "Refresh issues", { exact: true }).tap();
      await screen.getByText(/Showing the issues that loaded/).waitFor();
      await screen.getByRole("button", "Retry", { exact: true }).tap();
      await screen
        .getByText("Issues recovered on the linked environment", { exact: true })
        .waitFor();
      await browser.evaluate(() => {
        window.releaseSlowIssuesRead();

        return null;
      });

      try {
        await expect(
          screen.getByText("Updated issue from the slow environment", { exact: true }),
        ).toBeVisible();
      } finally {
        await app.screenshot("partial-issues-after-retry");
      }
    } finally {
      await server.stop();
    }
  },
);
