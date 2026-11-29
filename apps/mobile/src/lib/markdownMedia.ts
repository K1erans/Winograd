import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
} from "@t3tools/client-runtime/markdown-images";
import {
  audioMimeTypeFromExtension,
  mediaMimeTypeFromExtension,
} from "@t3tools/shared/mediaPreview";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { parseMarkdownFileLink } from "@t3tools/shared/markdownLinks";
import {
  mediaFileReference,
  mediaUrlReference,
  mediaReferenceFileName,
  type MediaReference,
} from "@t3tools/client-runtime/media-reference";
import { Predicate } from "effect";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { normalizeNativeMarkdownUrl, resolveMarkdownLinkPresentation } from "./markdownLinks";
import { resolveMobileMarkdownMediaSource } from "./markdownMediaSource";

import type { FilePreviewSource } from "../components/ui/FilePreviewModal";
import type { MediaVideoPreviewSource } from "./videoPreviewSource";
import type { MediaActionsSource } from "./mediaActionsSource";

const DOCUMENT_MIME_TYPES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    ".pdf": "application/pdf",
    ".csv": "text/csv",
    ".tsv": "text/tab-separated-values",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  }),
);

export function resolveMarkdownMediaPreview(
  href: string,
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId | undefined;
    readonly workspaceRoot: string | null | undefined;
    readonly captured?: boolean;
    readonly imageEmbed?: boolean;
  },
):
  | { readonly kind: "image"; readonly source: FilePreviewSource }
  | { readonly kind: "pdf" | "audio" | "document" | "file"; readonly source: FilePreviewSource }
  | { readonly kind: "video"; readonly source: MediaVideoPreviewSource }
  | null {
  if (parseMarkdownFileLink(href)?.line !== undefined) return null;
  const classified = classifyMarkdownImageSource(href, input.workspaceRoot);

  if (Predicate.isTagged(classified, "Direct") && /^data:(?!image\/|video\/)/i.test(classified.uri))
    return null;

  if (Predicate.isTagged(classified, "Direct") || Predicate.isTagged(classified, "WorkspaceFile")) {
    const path = Predicate.isTagged(classified, "Direct")
      ? classified.uri
      : splitFilePathPosition(classified.path).path;

    const reference = Predicate.isTagged(classified, "Direct")
      ? mediaUrlReference(path)
      : mediaFileReference(path, input.workspaceRoot);

    const name = reference && mediaReferenceFileName(reference);
    const extension = name?.slice(name.lastIndexOf(".")).toLowerCase() ?? "";

    const isFile =
      Predicate.isTagged(classified, "WorkspaceFile") || /^\.[a-z0-9]+$/i.test(extension);

    if (
      name &&
      isFile &&
      mediaMimeTypeFromExtension(extension) === null &&
      (!Predicate.isTagged(classified, "Direct") ||
        DOCUMENT_MIME_TYPES.has(extension) ||
        audioMimeTypeFromExtension(extension) !== null)
    ) {
      const audioMimeType = audioMimeTypeFromExtension(extension);

      const kind = audioMimeType
        ? "audio"
        : extension === ".pdf"
          ? "pdf"
          : Predicate.isTagged(classified, "WorkspaceFile")
            ? "file"
            : "document";

      const mimeType =
        audioMimeType ??
        (kind === "file" ? "text/plain" : DOCUMENT_MIME_TYPES.get(extension)) ??
        "application/octet-stream";

      const common = {
        kind: kind === "pdf" ? ("pdf" as const) : ("document" as const),
        name,
        mimeType,
      };

      if (Predicate.isTagged(classified, "Direct")) {
        const uri = normalizeNativeMarkdownUrl(path);

        return {
          kind,
          source: {
            ...common,
            uri,
            actionsSource: withMediaReference({ uri, name, mimeType: common.mimeType }, reference),
          },
        };
      }

      if (input.captured) return null;

      const resource = input.threadId
        ? { _tag: "media-file" as const, threadId: input.threadId, path }
        : input.workspaceRoot
          ? { _tag: "draft-workspace-file" as const, cwd: input.workspaceRoot, path }
          : null;

      if (!resource) return null;

      return {
        kind,
        source: {
          ...common,
          environmentId: input.environmentId,
          resource,
          srcFragment: markdownImageSourceFragment(href),
          actionsSource: withMediaReference(
            {
              environmentId: input.environmentId,
              threadId: input.threadId,
              resource,
              name,
              mimeType: common.mimeType,
            },
            reference,
          ),
        },
      };
    }
  }

  const media = resolveMobileMarkdownMediaSource(href, input);

  if (media === null || media.access === "unavailable") return null;

  if (input.captured && media.access !== "direct") return null;
  const { kind, name, mimeType, reference, srcFragment } = media;

  const target =
    media.access === "direct"
      ? { uri: normalizeNativeMarkdownUrl(media.uri) }
      : srcFragment
        ? { environmentId: input.environmentId, resource: media.resource, srcFragment }
        : { environmentId: input.environmentId, resource: media.resource };

  const actionsSource: MediaActionsSource =
    media.access === "direct"
      ? { reference, uri: media.uri, name, mimeType }
      : {
          reference,
          environmentId: input.environmentId,
          threadId: input.threadId,
          resource: media.resource,
          name,
          mimeType,
        };

  return kind === "video"
    ? { kind, source: { type: "media", name, mimeType, ...target, actionsSource } }
    : { kind, source: { kind, name, ...target, actionsSource } };
}

function withMediaReference<Source extends MediaActionsSource>(
  source: Source,
  reference: MediaReference | null | undefined,
): Source {
  return reference ? { ...source, reference } : source;
}

export function markdownFileEmbedLabel(
  href: string,
  input: Parameters<typeof resolveMarkdownMediaPreview>[1],
  standalone: boolean,
): string | null {
  const media = resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true });

  if (media) {
    if (
      media.kind === "image" ||
      ((media.kind === "video" || media.kind === "audio") && standalone)
    )
      return null;

    return media.source.name ?? null;
  }

  const file = resolveMarkdownLinkPresentation(href);

  if (file.kind === "file" && file.line === undefined) {
    if (mediaMimeTypeFromExtension(file.path.slice(file.path.lastIndexOf("."))) !== null)
      return null;
  }

  return file.kind === "file" ? file.label : null;
}
