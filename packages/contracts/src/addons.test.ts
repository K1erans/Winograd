import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { AddonId } from "./addons.ts";

const decodeId = Schema.decodeUnknownSync(AddonId);

describe("AddonId", () => {
  it("accepts file-name-safe ids up to 63 characters", () => {
    expect(decodeId("deploy-watcher")).toBe("deploy-watcher");
    expect(decodeId("a")).toBe("a");
    expect(decodeId("0-x")).toBe("0-x");
    expect(decodeId("a".repeat(63))).toBe("a".repeat(63));
  });

  it.each(["Foo", "-a", "a_b", "a b", " a", "a ", "a.ts", "a/b", "", "a".repeat(64)])(
    "rejects %j",
    (id) => {
      expect(() => decodeId(id)).toThrow();
    },
  );
});
