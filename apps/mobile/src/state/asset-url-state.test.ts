import { describe, expect, it } from "@effect/vitest";

import type { AssetUrlState as SharedAssetUrlState } from "@t3tools/client-runtime/state/assets";
import * as Data from "effect/Data";

import { deriveAssetUrlState, type AssetUrlState } from "./asset-url-state";

const Shared = Data.taggedEnum<SharedAssetUrlState>();
const Derived = Data.taggedEnum<AssetUrlState>();

describe("deriveAssetUrlState", () => {
  // regression: #9123 show an error instead of an endless preview spinner
  it("reports disconnected when the query failed while the environment is down", () => {
    for (const connectionPhase of ["available", "offline", "reconnecting", "error"] as const) {
      expect(deriveAssetUrlState({ connectionPhase, shared: Shared.Failure({}) })).toEqual(
        Derived.Failure({ reason: "disconnected" }),
      );
    }
  });
});
