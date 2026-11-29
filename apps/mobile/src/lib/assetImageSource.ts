import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  SOURCE_CONTROL_MEDIA_ASSET,
  type AssetResource,
  type EnvironmentId,
} from "@t3tools/contracts";
import type { ImageSource } from "expo-image";
import { Match, Predicate } from "effect";

/**
 * Signed URLs change on each mint and reconnect, so a URL-keyed cache misses every time.
 * Content that cannot change caches under its identity, and host files under the revision the
 * server read. Anything else stays keyed by URL.
 */
export function assetImageCacheKey(
  environmentId: EnvironmentId,
  resource: AssetResource,
  fileRevision?: string,
): string | undefined {
  return Match.value(resource).pipe(
    Match.tag(
      "attachment",
      (attachment) => `t3-attachment:${JSON.stringify([environmentId, attachment.attachmentId])}`,
    ),
    Match.tag(SOURCE_CONTROL_MEDIA_ASSET, (asset) => {
      const media = sourceControlClients.mediaUrl(asset.url);

      return media?.immutable
        ? `t3-media:${JSON.stringify([environmentId, media.fetchUrl])}`
        : undefined;
    }),
    Match.tag("media-file", "workspace-file", "draft-workspace-file", (file) =>
      fileRevision === undefined
        ? undefined
        : `t3-file:${JSON.stringify([
            environmentId,
            Predicate.isTagged(file, "draft-workspace-file") ? file.cwd : file.threadId,
            file.path,
            fileRevision,
          ])}`,
    ),
    // A tool can replace the image at its index, and nothing cheap identifies its bytes.
    Match.orElse(() => undefined),
  );
}

export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
): ImageSource {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision);

  return cacheKey === undefined ? { uri } : { uri, cacheKey };
}
