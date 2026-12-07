import { PROJECT_ROUTE_MESSAGE_MAX_LENGTH } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { projectRouteMessage } from "./projectRouteMessage.ts";

describe("projectRouteMessage", () => {
  it("trims, cuts to the limit and drops empty text", () => {
    expect(projectRouteMessage("  hello  ")).toBe("hello");
    expect(projectRouteMessage("   ")).toBeNull();
    expect(projectRouteMessage("")).toBeNull();
    expect(projectRouteMessage("a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH + 50))).toHaveLength(
      PROJECT_ROUTE_MESSAGE_MAX_LENGTH,
    );
  });

  it("never ends on half a surrogate pair or on whitespace", () => {
    const cut = projectRouteMessage("a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH - 1) + "😀");
    expect(cut).toBe("a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH - 1));
    expect(projectRouteMessage("a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH - 1) + " b")).toBe(
      "a".repeat(PROJECT_ROUTE_MESSAGE_MAX_LENGTH - 1),
    );
  });
});
