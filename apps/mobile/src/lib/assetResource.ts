import type { AssetResource } from "@t3tools/contracts";
import { Data } from "effect";

/** Variant constructors for the asset resources the host can mint URLs for. */
export const assetResource = Data.taggedEnum<AssetResource>();
