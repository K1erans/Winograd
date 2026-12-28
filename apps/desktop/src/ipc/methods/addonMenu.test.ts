import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({
  webContents: { getAllWebContents: vi.fn(() => []), getFocusedWebContents: vi.fn() },
}));

import * as DesktopApplicationMenu from "../../window/DesktopApplicationMenu.ts";
import { AddonMenuItems, setAddonMenu } from "./addonMenu.ts";

const decode = Schema.decodeUnknownExit(AddonMenuItems);
const item = { key: "env|addon|item", label: "Recheck", enabled: true };

describe("AddonMenuItems", () => {
  it("accepts bounded plain items and an empty list", () => {
    assert.isTrue(Exit.isSuccess(decode([item])));
    assert.isTrue(Exit.isSuccess(decode([])));
  });

  it("rejects anything that is not an array of well-formed items", () => {
    for (const bad of [
      null,
      "menu",
      { 0: item },
      [{ ...item, key: "" }],
      [{ ...item, label: "" }],
      [{ ...item, label: "   " }],
      [{ ...item, label: "x".repeat(201) }],
      [{ ...item, key: "k".repeat(513) }],
      [{ ...item, enabled: "yes" }],
      [{ key: "k", label: "l" }],
      [{ ...item, label: 7 }],
      Array.from({ length: 51 }, (_, index) => ({ ...item, key: `k${index}` })),
    ]) {
      assert.isTrue(Exit.isFailure(decode(bad)), JSON.stringify(bad)?.slice(0, 60));
    }
  });

  it("accepts exactly the maximum number of items", () => {
    assert.isTrue(
      Exit.isSuccess(
        decode(Array.from({ length: 50 }, (_, index) => ({ ...item, key: `k${index}` }))),
      ),
    );
  });
});

describe("setAddonMenu", () => {
  it.effect("hands validated items to the application menu, and refuses invalid ones", () =>
    Effect.gen(function* () {
      const received: Array<ReadonlyArray<unknown>> = [];

      const provide = Effect.provideService(DesktopApplicationMenu.DesktopApplicationMenu, {
        configure: Effect.void,
        setAddonItems: (items) =>
          Effect.sync(() => {
            received.push(items);
          }),
      });

      yield* setAddonMenu.handler([item]).pipe(provide);
      assert.deepEqual(received, [[item]]);

      const refused = yield* setAddonMenu
        .handler([{ ...item, label: "" }])
        .pipe(provide, Effect.flip);

      assert.isDefined(refused);
      assert.lengthOf(received, 1);
    }),
  );
});
