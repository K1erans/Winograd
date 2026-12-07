import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Layer from "effect/Layer";

import { RELAY_URL } from "../cloud/config.ts";
import { layerSigner } from "../cloud/dpop.ts";
import { t3Platform } from "../platform/native.ts";

export const layer = ManagedRelay.layer({
  relayUrl: RELAY_URL,
  clientId: RelayMobileClientId,
}).pipe(Layer.provideMerge(layerSigner(t3Platform)));
