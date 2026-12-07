import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { readLocalStorageValue } from "./hooks/useLocalStorage";
import {
  recordOpenedThreadTab,
  rememberSettledThreadTab,
  restoreSettledThreadTab,
  threadTabAfterClose,
  threadTabsAfterSettle,
  threadTabsWithRestored,
} from "./threadTabs";

describe("threadTabAfterClose", () => {
  it("moves to the right neighbour, else the left one, else nothing", () => {
    expect(threadTabAfterClose(["a", "b", "c"], "b")).toBe("c");
    expect(threadTabAfterClose(["a", "b", "c"], "c")).toBe("b");
    expect(threadTabAfterClose(["a"], "a")).toBeNull();
    expect(threadTabAfterClose(["a"], "missing")).toBeNull();
  });
});

describe("threadTabsAfterSettle", () => {
  const settled =
    (...keys: string[]) =>
    (key: string) =>
      keys.includes(key);

  it("closes settled tabs in the background", () => {
    expect(
      threadTabsAfterSettle(["a", "b", "c"], {
        isSettled: settled("b"),
        shownKey: "a",
      }),
    ).toEqual(["a", "c"]);
  });

  it("keeps the shown thread's tab while it is settled, and closes it once the user moves off", () => {
    const keys = ["a", "b"];

    expect(threadTabsAfterSettle(keys, { isSettled: settled("b"), shownKey: "b" })).toBe(keys);
    expect(threadTabsAfterSettle(keys, { isSettled: settled("b"), shownKey: "a" })).toEqual(["a"]);
  });

  it("returns the same list when nothing settled", () => {
    const keys = ["a", "draft", "unknown"];

    expect(
      threadTabsAfterSettle(keys, {
        isSettled: settled(),
        shownKey: "draft",
      }),
    ).toBe(keys);
  });

  it("never brings back a tab once its thread un-settles", () => {
    const closed = threadTabsAfterSettle(["a", "b"], {
      isSettled: settled("b"),
      shownKey: "a",
    });

    expect(
      threadTabsAfterSettle(closed, {
        isSettled: settled(),
        shownKey: "a",
      }),
    ).toEqual(["a"]);
  });
});

describe("threadTabsWithRestored", () => {
  it("puts the tab back at its old place, else at the end, never twice", () => {
    expect(threadTabsWithRestored(["a", "c"], "b", 1)).toEqual(["a", "b", "c"]);
    expect(threadTabsWithRestored(["a"], "b", 5)).toEqual(["a", "b"]);
    const keys = ["a", "b"];
    expect(threadTabsWithRestored(keys, "b", 0)).toBe(keys);
  });
});

describe("restoreSettledThreadTab", () => {
  const storedTabs = () =>
    readLocalStorageValue("t3code:thread-tabs:v1", [], Schema.Array(Schema.String));

  it("gives an undone settle its tab back where it was, and no tab to a thread that had none", () => {
    recordOpenedThreadTab("first");
    recordOpenedThreadTab("last");
    rememberSettledThreadTab("middle", 1);

    restoreSettledThreadTab("middle");
    restoreSettledThreadTab("never-opened");

    expect(storedTabs()).toEqual(["first", "middle", "last"]);
  });
});
