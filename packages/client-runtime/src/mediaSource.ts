import { AssetResource, type ThreadId } from "@t3tools/contracts";
import {
  audioMimeTypeFromExtension,
  mediaMimeType,
  mediaMimeTypeFromExtension,
} from "@t3tools/shared/mediaPreview";

import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
  type MarkdownImageSource,
} from "./markdownImages.ts";
import { fileBasename } from "@t3tools/shared/path";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { splitMarkdownLinkSearchAndHash } from "@t3tools/shared/markdownLinks";
import {
  mediaFileReference,
  mediaReferenceFileName,
  mediaUrlReference,
  type MediaReference,
} from "./mediaReference.ts";
import * as Data from "effect/Data";
import type * as Types from "effect/Types";

const ImageSource = Data.taggedEnum<MarkdownImageSource>();
const MediaFileResource = AssetResource.members[1];

export type MediaSourceResource = Extract<AssetResource, { readonly _tag: "media-file" }>;

export type ResolvedMediaSource = {
  readonly kind: "image" | "video";
  readonly mimeType: string;
  readonly name: string;
  readonly reference?: MediaReference;
  readonly srcFragment: string;
} & (
  | {
      readonly access: "direct";
      readonly uri: string;
    }
  | {
      readonly access: "environment";
      readonly resource: MediaSourceResource;
    }
  | {
      readonly access: "unavailable";
    }
);

export interface ResolveMediaSourceInput {
  readonly threadId: ThreadId | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly resolvedFilePath?: string | undefined;
  /** Image syntax can target an endpoint without a recognizable extension. */
  readonly imageEmbed?: boolean | undefined;
}

function classify(source: string, input: ResolveMediaSourceInput): MarkdownImageSource {
  return input.resolvedFilePath === undefined
    ? classifyMarkdownImageSource(source, input.workspaceRoot)
    : ImageSource.WorkspaceFile({ path: input.resolvedFilePath });
}

export function resolveMediaSource(
  source: string,
  input: ResolveMediaSourceInput,
): ResolvedMediaSource | null {
  const classified = classify(source, input);

  if (ImageSource.$is("Blocked")(classified)) return null;

  const path = ImageSource.$is("Direct")(classified)
    ? splitMarkdownLinkSearchAndHash(classified.uri).path
    : splitFilePathPosition(classified.path).path;

  // Local paths have already been decoded. Do not interpret literal #, ?, or % characters again.
  // A data URI carries no file name; its last path segment is the payload.
  const basename = /^data:/i.test(path) ? "" : fileBasename(path);
  const extensionIndex = basename.lastIndexOf(".");

  const detectedMimeType = ImageSource.$is("Direct")(classified)
    ? mediaMimeType(classified.uri)
    : extensionIndex < 0
      ? null
      : (mediaMimeTypeFromExtension(basename.slice(extensionIndex)) ??
        audioMimeTypeFromExtension(basename.slice(extensionIndex)));

  const mimeType = detectedMimeType ?? (input.imageEmbed ? "image/*" : null);

  if (mimeType === null || mimeType.startsWith("audio/")) return null;
  const kind = mimeType.startsWith("video/") ? "video" : "image";

  const reference = ImageSource.$is("Direct")(classified)
    ? mediaUrlReference(classified.uri)
    : mediaFileReference(path, input.workspaceRoot);

  const name = (reference && mediaReferenceFileName(reference)) || basename || kind;

  const common: Types.Mutable<
    Pick<ResolvedMediaSource, "kind" | "mimeType" | "name" | "reference" | "srcFragment">
  > = { kind, mimeType, name, srcFragment: markdownImageSourceFragment(source) };

  if (reference) common.reference = reference;

  if (ImageSource.$is("Direct")(classified)) {
    return { ...common, access: "direct", uri: classified.uri };
  }

  if (input.threadId === undefined) return { ...common, access: "unavailable" };

  return {
    ...common,
    access: "environment",
    // A file the agent named can hold any path; this only addresses it, the host checks it.
    resource: MediaFileResource.make(
      classified.relative
        ? { threadId: input.threadId, path, hostOnly: true }
        : { threadId: input.threadId, path },
      { disableChecks: true },
    ),
  };
}
