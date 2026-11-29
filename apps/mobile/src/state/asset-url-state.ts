import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { AssetUrlState as SharedAssetUrlState } from "@t3tools/client-runtime/state/assets";
import { Data, Predicate } from "effect";

export type AssetUrlFailureReason = "disconnected" | "failed" | "missing-file-access";

export type AssetUrlState =
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failure"; readonly reason: AssetUrlFailureReason }
  | Extract<SharedAssetUrlState, { readonly _tag: "Success" }>;

const AssetUrlState = Data.taggedEnum<AssetUrlState>();

export function deriveAssetUrlState(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly shared: SharedAssetUrlState;
}): AssetUrlState {
  if (
    input.connectionPhase === "offline" ||
    input.connectionPhase === "reconnecting" ||
    input.connectionPhase === "error" ||
    input.connectionPhase === "unsupported"
  ) {
    return AssetUrlState.Failure({ reason: "disconnected" });
  }

  if (Predicate.isTagged(input.shared, "Success")) {
    return input.shared;
  }

  switch (input.connectionPhase) {
    // available means idle before dialing. A query failure there means disconnected, not missing file.
    case "available":
      return Predicate.isTagged(input.shared, "Failure")
        ? AssetUrlState.Failure({ reason: "disconnected" })
        : AssetUrlState.Loading();
    case "connecting":
      return AssetUrlState.Loading();
    case "connected":
      return Predicate.isTagged(input.shared, "Failure")
        ? AssetUrlState.Failure({ reason: input.shared.reason ?? "failed" })
        : AssetUrlState.Loading();
  }
}
