/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "A commit reported complete stays successful when its connection drops",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("config", "user.name", "Scenario");
    await git("config", "user.email", "scenario@example.invalid");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${project}/change.txt`, "A local change\n");
      }),
    );

    await browser.addInitScript(() => {
      const listen = WebSocket.prototype.addEventListener;
      // SAFETY: the wrapper implements the generic (string, listener, options) overload and forwards every call to the original (wrapping only function listeners for "message"); only the keyed-event overloads cannot be spelled by one function expression.
      WebSocket.prototype.addEventListener = function (
        this: WebSocket,
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type !== "message" || typeof listener !== "function") {
          return listen.call(this, type, listener, options);
        }

        let completedRequest: string | undefined;

        return listen.call(
          this,
          type,
          (event: Event) => {
            // SAFETY: this listener is registered only for the "message" type (other types return early above), and WebSocket dispatches those events as MessageEvent.
            const { data } = event as MessageEvent;
            const messages = typeof data === "string" ? [JSON.parse(data)].flat() : [];

            // Let the client handle the real result while holding back the stream's closing reply.
            if (
              messages.some(
                (message) =>
                  message?._tag === "Exit" && String(message.requestId) === completedRequest,
              )
            )
              return;

            const completed = messages.find(
              (message) =>
                message?._tag === "Chunk" &&
                message.values.some((value: { kind?: string }) => value.kind === "action_finished"),
            );

            if (completed) completedRequest = String(completed.requestId);
            listener.call(this, event);

            if (completed) {
              document.documentElement.dataset.scenarioCommitResult = "received";
              document.addEventListener(
                "scenario-disconnect",
                () => {
                  listen.call(this, "close", () => {
                    document.documentElement.dataset.scenarioCommitSocket = "closed";
                  });
                  this.close();
                },
                { once: true },
              );
            }
          },
          options,
        );
      } as typeof WebSocket.prototype.addEventListener;
    });

    await t3.open("/");
    const actions = screen.getByRole("button", "Git action options");
    await actions.tap();
    await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
    await screen.getByPlaceholder("Leave empty to auto-generate").fill("Commit the local change");
    await screen.getByRole("dialog").getByRole("button", "Commit", { exact: true }).tap();
    await browser
      .locator('html[data-scenario-commit-result="received"]')
      .waitFor({ state: "attached" });

    const commit = (await git("log", "-1", "--format=%s")).stdout.trim();

    if (commit !== "Commit the local change") throw new Error(`Unexpected commit: ${commit}`);
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("scenario-disconnect"));

      return null;
    });
    await browser
      .locator('html[data-scenario-commit-socket="closed"]')
      .waitFor({ state: "attached" });
    await app.screenshot("commit-after-disconnect");
    await expect(screen.getByText(/^Committed [a-f0-9]+$/)).toBeVisible();
  },
);
