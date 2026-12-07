import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  SOURCE_CONTROL_MEDIA_ASSET,
  type AssetResource,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import type { AssetUrlState } from "../../state/assets.ts";

export interface ForgeMediaLocation {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repository?: string;
}

export type ForgeMediaSource =
  | { readonly environmentId: EnvironmentId; readonly resource: AssetResource }
  | { readonly url: string };

/** Resolves a forge media URL to a server-proxied asset resource when the forge requires auth. */
export function forgeMediaSource(
  url: string,
  location: ForgeMediaLocation | null,
): ForgeMediaSource {
  const fetchUrl = sourceControlClients.mediaUrl(url)?.fetchUrl;

  if (!location || !fetchUrl) return { url };

  const resource: AssetResource = location.repository
    ? {
        _tag: SOURCE_CONTROL_MEDIA_ASSET,
        cwd: location.cwd,
        url: fetchUrl,
        repository: location.repository,
      }
    : {
        _tag: SOURCE_CONTROL_MEDIA_ASSET,
        cwd: location.cwd,
        url: fetchUrl,
      };

  return { environmentId: location.environmentId, resource };
}

export interface ForgeMediaUri {
  readonly uri: string | null;
  readonly proxied: boolean;
  readonly unavailable: boolean;
}

/**
 * A connected server that refuses to sign the URL cannot fetch that host (an older release, or a
 * host turned off), so load it directly as the web does: public media still shows.
 */
export function forgeMediaUri(url: string, proxied: boolean, asset: AssetUrlState): ForgeMediaUri {
  if (
    !proxied ||
    (Predicate.isTagged(asset, "Failure") && asset.reason !== "missing-file-access")
  ) {
    return { uri: url, proxied: false, unavailable: false };
  }

  return {
    uri: Predicate.isTagged(asset, "Success") ? asset.url : null,
    proxied: true,
    unavailable: Predicate.isTagged(asset, "Failure"),
  };
}
