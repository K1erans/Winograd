/// <reference lib="dom" />
import type { Browser } from "@e2e-dev/web";
import type { IssueDetail, IssueRef } from "@t3tools/contracts";

import { rpcExitFrame, rpcSuccessExit } from "./rpc-wire.ts";

export async function stubIssueDetail(browser: Browser) {
  await browser.addInitScript(
    ({ exitFrame, successExit }) => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- this function is serialized into the browser page, where no decoder can be imported, and `send` takes a string or binary data by its DOM type
        const text = typeof data === "string" ? data : null;

        const request: { _tag: string; id: string; tag: string; payload: IssueRef } | null =
          text === null ? null : JSON.parse(text);

        if (request?._tag !== "Request" || request.tag !== "issues.detail")
          return send.call(this, data);

        const reply = (value: IssueDetail) =>
          this.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                ...exitFrame,
                requestId: request.id,
                exit: { ...successExit, value },
              }),
            }),
          );

        const { projectId, tracker, scope, key } = request.payload;

        const detail: IssueDetail = {
          projectId,
          tracker,
          scope,
          key,
          host: "github.com",
          displayKey: "#42",
          projectTitle: "demo",
          title: "Publish the release notes",
          body: "Check the release notes.",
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
            assignees: false,
            labels: false,
          },
          states: [],
          viewer: null,
          comments: [],
          commentsCursor: null,
          events: [],
          linkedPullRequests: [],
        };

        queueMicrotask(() => reply(detail));
      };
    },
    { exitFrame: rpcExitFrame(), successExit: rpcSuccessExit() },
  );
}
