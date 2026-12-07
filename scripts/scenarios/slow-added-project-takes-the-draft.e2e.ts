/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "A newly added project takes the draft when the project list updates late",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const workspace = await t3.project("demo", { "next/README.md": "" });
    await browser.addInitScript(() => {
      let creating: { requestId: string; projectId: string } | undefined;
      const reply = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      document.addEventListener("release-project-update", () => released.resolve(), {
        once: true,
      });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          for (const request of [JSON.parse(data)].flat()) {
            if (
              request?._tag === "Request" &&
              request.tag === "projects.mutate" &&
              request.payload.type === "project.create"
            ) {
              creating = { requestId: String(request.id), projectId: request.payload.projectId };
            }
          }
        }

        return send.call(this, data);
      };

      const listen = WebSocket.prototype.addEventListener;
      // SAFETY: the wrapper takes (type, listener, options) like the original, and every path calls `listen` with the same type and options, wrapping only the listener of "message" subscriptions with a function listener, so it behaves as the overloaded method for every call; the wrapper's broad `type: string` is what the overloads' event-map generics cannot express.
      WebSocket.prototype.addEventListener = function (
        this: WebSocket,
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type !== "message" || typeof listener !== "function") {
          return listen.call(this, type, listener, options);
        }

        return listen.call(
          this,
          type,
          (event: Event) => {
            // SAFETY: this listener is only registered for the "message" type, and a WebSocket dispatches a MessageEvent for it.
            const { data } = event as MessageEvent;
            const frames = typeof data === "string" ? [JSON.parse(data)].flat() : [];

            if (
              frames.some(
                (frame) =>
                  frame?._tag === "Exit" &&
                  frame.exit?._tag === "Success" &&
                  String(frame.requestId) === creating?.requestId,
              )
            ) {
              document.documentElement.dataset.createdProject = creating?.projectId;
              reply.resolve();
            }

            if (
              frames.some(
                (frame) =>
                  frame?._tag === "Chunk" &&
                  [frame.values]
                    .flat()
                    .some(
                      (value) =>
                        value?.kind === "project.updated" &&
                        value.project?.id === creating?.projectId,
                    ),
              )
            ) {
              // Hold the project list back until the test releases it, after the reply.
              void Promise.all([reply.promise, released.promise]).then(() =>
                listener.call(this, event),
              );
            } else {
              listener.call(this, event);
            }
          },
          options,
        );
      } as typeof WebSocket.prototype.addEventListener;
    });

    await t3.open();
    const composer = screen.getByRole("textbox");
    const draftText = "Plan the next project";
    await composer.fill(draftText);
    await browser.locator("[data-draft-project-trigger]").tap();
    await screen.getByRole("option", "Add project").tap();
    await screen.getByText("Local folder").tap();
    await screen.getByRole("combobox").fill(`${workspace}/next`);
    await browser.keyboard.press("Enter");

    const created = browser.locator("html[data-created-project]");
    await created.waitFor();
    t3.trackProject((await created.getAttribute("data-created-project"))!);
    await browser.locator("[data-command-palette]").waitFor({ state: "hidden" });
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("release-project-update"));

      return null;
    });
    await expect(browser.locator("[data-draft-project-trigger]")).toHaveText("next");
    await app.screenshot("composer-after-late-project-update");
    await expect(composer).toContainText(draftText);
  },
);
