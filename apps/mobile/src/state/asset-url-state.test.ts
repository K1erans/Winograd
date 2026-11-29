import { describe, expect, it } from "@effect/vitest";

import type { AssetUrlState as SharedAssetUrlState } from "@t3tools/client-runtime/state/assets";
import * as Data from "effect/Data";

import { deriveAssetUrlState, type AssetUrlState } from "./asset-url-state";

const Shared = Data.taggedEnum<SharedAssetUrlState>();
const Derived = Data.taggedEnum<AssetUrlState>();

const SUCCESS = {
  _tag: "Success" as const,
  url: "https://environment.example/api/assets/abc",
  expiresAt: Number.MAX_SAFE_INTEGER,
};

describe("deriveAssetUrlState", () => {
  it("stops waiting once the environment is offline, retrying, or in error", () => {
    for (const connectionPhase of ["offline", "reconnecting", "error"] as const) {
      expect(deriveAssetUrlState({ connectionPhase, shared: Shared.Loading() })).toEqual(
        Derived.Failure({ reason: "disconnected" }),
      );
    }
  });

  // regression: #9123 show an error instead of an endless preview spinner
  it("reports disconnected when the query failed while the environment is down", () => {
    for (const connectionPhase of ["available", "offline", "reconnecting", "error"] as const) {
      expect(deriveAssetUrlState({ connectionPhase, shared: Shared.Failure({}) })).toEqual(
        Derived.Failure({ reason: "disconnected" }),
      );
    }
  });

  it("does not hand out a resolved URL for a disconnected environment", () => {
    for (const connectionPhase of ["offline", "reconnecting", "error"] as const) {
      expect(deriveAssetUrlState({ connectionPhase, shared: SUCCESS })).toEqual(
        Derived.Failure({ reason: "disconnected" }),
      );
    }
  });
});
