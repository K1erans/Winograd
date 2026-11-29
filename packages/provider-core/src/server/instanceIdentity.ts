import type { ProviderDriverKind, ServerProvider } from "@t3tools/contracts";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";

export const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly driverKind: ProviderDriverKind;
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => {
    let provider: ServerProvider = {
      ...snapshot,
      instanceId: input.instanceId,
      driver: input.driverKind,
      continuation: { groupKey: input.continuationGroupKey },
    };

    if (input.displayName) {
      provider = { ...provider, displayName: input.displayName };
    }

    if (input.accentColor) {
      provider = { ...provider, accentColor: input.accentColor };
    }

    return provider;
  };
