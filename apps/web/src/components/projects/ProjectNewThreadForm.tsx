import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { msg, useGT, useMessages } from "gt-react";
import { ArrowUpIcon, ImageIcon, XIcon } from "lucide-react";
import { type ClipboardEvent, useState } from "react";

import type { ComposerImageAttachment } from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";
import {
  classifyComposerAttachmentFile,
  clipboardHtmlImageContent,
  clipboardImageNotReady,
  imagesToAttachBesidePastedText,
  normalizeComposerImageFileMimeType,
  prepareComposerImageFile,
  shouldHandleComposerAttachmentPaste,
} from "../chat/composerAttachmentFiles";
import { ComposerImageThumbnail } from "../chat/ComposerImageThumbnail";
import { splitTransferredFiles } from "../chat/workspaceFileDrop";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

interface StagedImage {
  readonly id: string;
  readonly name: string;
  readonly file: File;
  /** The file to send, or null when it could not be prepared. */
  readonly prepared: Promise<File | null>;
}

function reportImageError(title: string) {
  toastManager.add({ type: "error", title });
}

/** The project page's prompt box: text and pasted images that start a thread together. */
export function ProjectNewThreadForm(props: {
  readonly title: string;
  readonly onStart: (
    prompt: string,
    images: ReadonlyArray<ComposerImageAttachment>,
  ) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [prompt, setPrompt] = useState("");
  const [images, setImages] = useState<ReadonlyArray<StagedImage>>([]);
  const [starting, setStarting] = useState(false);

  const removeImage = (id: string) =>
    setImages((current) => current.filter((image) => image.id !== id));

  const prepareImage = async (id: string, file: File) => {
    const result = await prepareComposerImageFile(file, m);

    if (result.ok) return result.file;
    removeImage(id);
    reportImageError(result.error);

    return null;
  };

  const addImages = (files: ReadonlyArray<File>) => {
    const added: StagedImage[] = [];

    for (const file of files) {
      if (images.length + added.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        reportImageError(
          m(
            msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
          ),
        );
        break;
      }

      if (classifyComposerAttachmentFile(file) === "unsupported-image") {
        reportImageError(
          m(
            msg`'${{ name: file.name }}' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.`,
          ),
        );
        continue;
      }

      const id = randomUUID();
      const image = normalizeComposerImageFileMimeType(file);
      added.push({
        id,
        name: image.name.trim() ? image.name : "image",
        file: image,
        prepared: prepareImage(id, image),
      });
    }

    if (added.length > 0) setImages((current) => [...current, ...added]);
  };

  // The chat composer's rules for images; other files need its inline chips, so they stay out.
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (starting) return;
    const transferred = splitTransferredFiles(event.clipboardData);

    if (clipboardImageNotReady({ types: event.clipboardData.types, ...transferred })) {
      event.preventDefault();
      reportImageError(
        m(msg("The pasted image has not finished copying. Paste again in a moment.")),
      );

      return;
    }

    const files = transferred.files.filter(
      (file) => classifyComposerAttachmentFile(file) !== "file",
    );

    if (files.length === 0) return;
    const plainText = event.clipboardData.getData("text/plain");
    const htmlImage = clipboardHtmlImageContent(event.clipboardData.getData("text/html"));

    if (
      shouldHandleComposerAttachmentPaste({
        files,
        plainText,
        htmlIsOnlyImage: htmlImage === "only-image",
      })
    ) {
      event.preventDefault();
      addImages(files);

      return;
    }

    addImages(
      imagesToAttachBesidePastedText({
        files,
        plainText,
        htmlHasImageAndText: htmlImage === "image-and-text",
      }),
    );
  };

  const startWithImages = async () => {
    const files = await Promise.all(images.map((image) => image.prepared));

    // A failed image's error is on screen; the text and the other images stay for another try.
    if (files.includes(null)) return;

    await props.onStart(
      prompt,
      images.flatMap(({ id }, index): ComposerImageAttachment[] => {
        const file = files[index];

        return file
          ? [
              {
                type: "image",
                id,
                name: file.name.trim() ? file.name : "image",
                mimeType: file.type,
                sizeBytes: file.size,
                previewUrl: URL.createObjectURL(file),
                file,
              },
            ]
          : [];
      }),
    );
  };

  const start = () => {
    if (starting) return;
    setStarting(true);
    void startWithImages().finally(() => setStarting(false));
  };

  return (
    <form
      className="flex flex-col gap-2 rounded-xl border bg-card p-3 focus-within:border-ring"
      onSubmit={(event) => {
        event.preventDefault();
        start();
      }}
    >
      {images.length > 0 ? (
        <ul className="flex flex-wrap gap-2" aria-label={gt`Attached files`}>
          {images.map((image) => (
            <li
              key={image.id}
              className="relative size-16 shrink-0 overflow-hidden rounded-lg border border-border/80 bg-background"
            >
              <ComposerImageThumbnail
                file={image.file}
                alt={image.name}
                className="size-full object-cover"
                fallback={
                  <span
                    role="img"
                    aria-label={gt`Image attachment`}
                    className="flex size-full items-center justify-center text-secondary-label"
                  >
                    <ImageIcon aria-hidden className="size-4" />
                  </span>
                }
              />
              <span className="absolute top-1 right-1 flex">
                <Button
                  variant="media-close"
                  size="icon-xs"
                  disabled={starting}
                  aria-label={gt`Remove ${{ name: image.name }}`}
                  onClick={() => removeImage(image.id)}
                >
                  <XIcon />
                </Button>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <textarea
        aria-label={gt`New thread in ${{ project: props.title }}`}
        placeholder={gt`New thread in ${{ project: props.title }}`}
        className="min-h-16 w-full resize-none bg-transparent px-1 text-sm outline-none placeholder:text-muted-foreground"
        value={prompt}
        readOnly={starting}
        onChange={(event) => setPrompt(event.target.value)}
        onPaste={onPaste}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          start();
        }}
      />
      <div className="flex justify-end">
        <Button type="submit" size="icon-sm" aria-label={gt`Start thread`}>
          <ArrowUpIcon />
        </Button>
      </div>
    </form>
  );
}
