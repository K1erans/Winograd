import {
  LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES,
  type DesktopLocalMirrorDownloadSkippedFileInput,
  type EnvironmentId,
  type LocalMirrorSkippedLargeFile,
} from "@t3tools/contracts";
import type * as Types from "effect/Types";
import { T, useGT } from "gt-react";
import { DownloadIcon, FileWarningIcon } from "lucide-react";
import { useState } from "react";

import { announce } from "~/lib/announce";
import { getDesktopLocalMirrorBridge } from "../../openInDispatch";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { formatLocalMirrorBytes } from "./localMirrorFormat";

export function LocalMirrorSkippedFilesControl({
  environmentId,
  environmentLabel,
  workspaceRoot,
  skippedFiles,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | null;
  readonly workspaceRoot: string;
  readonly skippedFiles: readonly LocalMirrorSkippedLargeFile[];
}) {
  const gt = useGT();
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null);

  if (skippedFiles.length === 0) return null;

  const handleDownload = async (relativePath: string) => {
    const mirror = getDesktopLocalMirrorBridge();

    if (!mirror || downloadingPath !== null) return;
    setDownloadingPath(relativePath);

    const downloadInput: Types.Mutable<DesktopLocalMirrorDownloadSkippedFileInput> = {
      environmentId,
      workspaceRoot,
      relativePath,
    };

    if (environmentLabel) {
      downloadInput.environmentLabel = environmentLabel;
    }

    const result = mirror.downloadSkippedFile
      ? await mirror.downloadSkippedFile(downloadInput)
      : await mirror.materializeFile(downloadInput);

    setDownloadingPath(null);

    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt("Failed to download {path}", { path: relativePath }),
        description: result.message,
      });

      return;
    }

    announce(gt("Downloaded {path} into Local Mirror", { path: relativePath }));
    toastManager.add({
      type: "success",
      title: gt("Downloaded {path}", { path: relativePath }),
      description: gt("Saved into your Local Mirror ({size}).", {
        size: formatLocalMirrorBytes(result.sizeBytes),
      }),
    });
  };

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={gt(
              "{count, plural, one {# large file skipped} other {# large files skipped}}",
              {
                count: skippedFiles.length,
              },
            )}
          />
        }
      >
        <FileWarningIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span className="text-xs text-muted-foreground">
          {gt("{count} >10 MB", { count: skippedFiles.length })}
        </span>
      </PopoverTrigger>
      <PopoverPopup align="end" padding="compact" width="md">
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-0.5">
            <PopoverTitle>
              <T>Skipped large files</T>
            </PopoverTitle>
            <p className="text-xs text-muted-foreground">
              <T>
                Files over 10 MB are skipped during bulk Local Mirror sync. Download individual
                files on demand up to 100 MB.
              </T>
            </p>
          </div>
          <ul className="max-h-64 divide-y divide-border/60 overflow-y-auto rounded-md border border-border/70">
            {skippedFiles.map((file) => {
              const exceedsSingleCap = file.sizeBytes > LOCAL_MIRROR_MAX_SINGLE_FILE_BYTES;
              const isDownloading = downloadingPath === file.relativePath;

              return (
                <li
                  key={file.relativePath}
                  className="flex items-center justify-between gap-2 px-2.5 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-foreground">{file.relativePath}</div>
                    <div className="text-muted-foreground">
                      {exceedsSingleCap
                        ? gt("{size} · Over 100 MB limit", {
                            size: formatLocalMirrorBytes(file.sizeBytes),
                          })
                        : formatLocalMirrorBytes(file.sizeBytes)}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={exceedsSingleCap || downloadingPath !== null}
                    onClick={() => {
                      void handleDownload(file.relativePath);
                    }}
                  >
                    {isDownloading ? (
                      <Spinner />
                    ) : (
                      <DownloadIcon aria-hidden="true" className="size-3.5" />
                    )}
                    <T>Download</T>
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
