import { T, useGT } from "gt-react";
import { useEffect, useRef } from "react";
import { Button } from "~/components/ui/button";
import type { AttachFile } from "./DesktopScreen";

export function CaptureReview({
  file,
  onAttachFile,
  dismiss,
}: {
  file: File;
  onAttachFile: AttachFile | undefined;
  dismiss: () => void;
}) {
  const gt = useGT();
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  const isVideo = file.type.startsWith("video/");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The capture's object URL and editable pixels live only for this review.
  useEffect(() => {
    const next = URL.createObjectURL(file);

    if (video.current) video.current.src = next;
    const target = canvas.current;

    if (target)
      void createImageBitmap(file).then((image) => {
        target.width = image.width;
        target.height = image.height;
        target.getContext("2d")?.drawImage(image, 0, 0);
        image.close();
      });

    return () => URL.revokeObjectURL(next);
  }, [file]);

  function read() {
    const current = canvas.current;

    if (!current) return Promise.resolve(file);

    return new Promise<File>((resolve, reject) =>
      current.toBlob((blob) => {
        if (blob) resolve(new File([blob], file.name, { type: "image/png" }));
        else reject(new Error(gt`Could not save screenshot.`));
      }),
    );
  }

  return (
    <div className="absolute inset-0 flex flex-col items-center gap-2 bg-background p-2">
      {isVideo ? (
        <video controls ref={video} className="min-h-0 flex-1" />
      ) : (
        <>
          <p>
            <T>Draw on the screenshot to mark a problem.</T>
          </p>
          <div className="grid min-h-0 flex-1 place-items-center">
            <canvas
              className="max-h-full max-w-full cursor-crosshair touch-none"
              ref={canvas}
              onPointerDown={(e) => {
                const el = e.currentTarget;
                el.setPointerCapture(e.pointerId);
                const context = el.getContext("2d");

                if (!context) return;
                context.strokeStyle = "#fb3640";
                context.lineWidth = 4;
                context.lineCap = "round";
                context.beginPath();
                context.moveTo(
                  (e.nativeEvent.offsetX * el.width) / el.clientWidth,
                  (e.nativeEvent.offsetY * el.height) / el.clientHeight,
                );
              }}
              onPointerMove={(e) => {
                const el = e.currentTarget;

                if (!el.hasPointerCapture(e.pointerId)) return;
                const context = el.getContext("2d");
                context?.lineTo(
                  (e.nativeEvent.offsetX * el.width) / el.clientWidth,
                  (e.nativeEvent.offsetY * el.height) / el.clientHeight,
                );
                context?.stroke();
              }}
            />
          </div>
        </>
      )}
      <div className="flex flex-wrap gap-1">
        {!isVideo ? (
          <Button
            size="compact"
            variant="outline"
            onClick={async () => {
              const image = await createImageBitmap(file);
              canvas.current?.getContext("2d")?.drawImage(image, 0, 0);
              image.close();
            }}
          >
            <T>Clear marks</T>
          </Button>
        ) : null}
        <Button size="compact" variant="ghost" onClick={dismiss}>
          <T>Discard</T>
        </Button>
        <Button
          size="compact"
          variant="outline"
          onClick={async () => {
            const link = document.createElement("a");
            link.download = file.name;
            link.href = URL.createObjectURL(await read());
            link.click();
            URL.revokeObjectURL(link.href);
          }}
        >
          <T>Save</T>
        </Button>
        {onAttachFile ? (
          <Button
            size="compact"
            onClick={async () => {
              await onAttachFile(read, dismiss);
            }}
          >
            <T>Attach to thread</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
