import {
  createDesktopViewer,
  disconnectedDesktop,
  type DesktopViewer,
} from "@t3tools/client-runtime/test-desktop/viewer";
import type { DesktopSession, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  Camera,
  Circle,
  Maximize,
  Monitor,
  MoreHorizontal,
  PictureInPicture2,
  Square,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { readFileAsDataUrl } from "~/lib/imageCompression";
import { desktopUrl } from "~/state/testDesktop";
import { useStableCallback } from "~/hooks/useStableCallback";
import { CaptureReview } from "./CaptureReview";

export type AttachFile = (read: () => Promise<File>, attached?: () => void) => Promise<void>;

export function DesktopScreen({
  session,
  environmentId,
  visible,
  onAttachFile,
  onCapture,
}: {
  readonly onCapture: (id: string, active: boolean) => void;
  readonly session: DesktopSession;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly onAttachFile: AttachFile | undefined;
}) {
  const gt = useGT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewer = useRef<DesktopViewer | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const [state, setState] = useState(disconnectedDesktop);
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  const [actual, setActual] = useState(false);
  const [focused, setFocused] = useState(false);
  const [tools, setTools] = useState(false);
  const [recording, setRecording] = useState(false);
  const [capture, setCapture] = useState<File | null>(null);
  const [clipboard, setClipboard] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [international, setInternational] = useState("");
  const [popup, setPopup] = useState<Window | null>(null);
  const { id } = session;
  const launchError = session.log.split("\n").find((line) => line.startsWith("Launch failed."));
  const pendingCapture = recording || !!capture;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Protect the local recording or unsaved review while navigating between viewers or unloading the window.
  useEffect(() => {
    if (!pendingCapture) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    onCapture(id, true);

    return () => {
      window.removeEventListener("beforeunload", warn);
      onCapture(id, false);
    };
  }, [id, onCapture, pendingCapture]);
  const updateVisibility = useStableCallback(() => viewer.current?.visible(visible || !!popup));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Bind the media stream to the guest canvas and release the viewer when its window closes.
  useEffect(() => {
    const screen = canvas.current;

    if (!screen || (popup && screen.ownerDocument !== popup.document)) return;

    const client = createDesktopViewer({
      canvas: screen,
      access: () => desktopUrl(environmentId, id),
      onState(next) {
        setState(next);

        if (!next.control) setClipboard(null);
      },
      onError: setError,
      onClipboard: setClipboard,
      onFile(name, data) {
        const link = document.createElement("a");
        link.download = name;
        link.href = "data:application/octet-stream;base64," + data;
        link.click();
      },
    });

    viewer.current = client;
    updateVisibility();

    return () => {
      const active = recorder.current;

      if (active && active.state !== "inactive") active.stop();
      client.dispose();
      viewer.current = null;
    };
  }, [environmentId, id, popup, updateVisibility]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Stop requesting frames when the parent panel is hidden.
  useEffect(() => {
    viewer.current?.visible(visible || !!popup);
  }, [visible, popup]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Child windows share the viewer lifetime and update the parent on native close.
  useEffect(() => {
    if (!popup) return;

    const close = () => {
      setPopup(null);
      setMuted(true);
    };

    popup.addEventListener("pagehide", close);

    return () => {
      popup.removeEventListener("pagehide", close);
      popup.close();
    };
  }, [popup]);

  async function popOut() {
    if (popup) {
      popup.close();

      return;
    }

    const target = window.desktopBridge?.prepareDesktopWindow
      ? await window.desktopBridge.prepareDesktopWindow()
      : "_blank";

    if (!canvas.current || !target) return;
    const child = window.open("about:blank", target, "popup,width=1280,height=820");

    if (!child) {
      setError(gt`Allow pop-ups to open the desktop in a separate window.`);

      return;
    }

    child.document.title = session.name;
    child.document.body.className = "h-screen";
    child.document.documentElement.className = document.documentElement.className;

    for (const style of document.querySelectorAll('style, link[rel="stylesheet"]')) {
      child.document.head.append(style.cloneNode(true));
    }

    setMuted(true);
    setPopup(child);
  }

  function toggleRecording() {
    if (recorder.current?.state === "recording") {
      recorder.current.stop();

      return;
    }

    const screen = canvas.current;

    if (!screen) return;

    try {
      const stream = screen.captureStream(30);
      const captureRecorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      let size = 0;
      captureRecorder.ondataavailable = (e) => {
        chunks.push(e.data);
        size += e.data.size;

        if (size > 48 * 1024 * 1024 && captureRecorder.state === "recording")
          captureRecorder.stop();
      };

      captureRecorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        const type = captureRecorder.mimeType.split(";")[0] || "video/webm";
        setCapture(
          new File(chunks, type === "video/mp4" ? "desktop.mp4" : "desktop.webm", { type }),
        );
        setRecording(false);
        viewer.current?.recording(false);
        recorder.current = null;
      };

      captureRecorder.start(1000);
      recorder.current = captureRecorder;
      viewer.current?.recording(true);
      setRecording(true);
    } catch {
      setError(gt`Screen recording is unavailable in this browser.`);
    }
  }

  function shortcut(codes: readonly string[]) {
    const client = viewer.current;

    for (const code of codes) client?.input({ type: "key", code, down: true });

    for (const code of codes.toReversed()) client?.input({ type: "key", code, down: false });
    canvas.current?.focus();
  }

  async function upload(file: File) {
    if (file.size > 4 * 1024 * 1024) {
      setError(gt`Choose a file up to 4 MB.`);

      return;
    }

    const send = viewer.current?.prepareTransfer();
    const data = await readFileAsDataUrl(file);
    send?.({ type: "upload", name: file.name, data: data.slice(data.indexOf(",") + 1) });
  }

  function screenshot() {
    canvas.current?.toBlob((blob) => {
      if (blob) setCapture(new File([blob], "desktop.png", { type: "image/png" }));
    });
  }

  const content = (
    <div className="flex size-full min-h-0 min-w-0 flex-1 flex-col gap-1 overflow-hidden bg-background text-xs text-foreground">
      <div className="flex flex-wrap items-center gap-1 px-2">
        <span className="min-w-12 flex-1 truncate font-medium">
          {session.name} · {session.build}
        </span>
        {state.latency !== null ? (
          <span className="text-muted-foreground">
            <T>
              <Var>{state.latency}</Var> ms · <Var>{state.fps}</Var> fps
            </T>
          </span>
        ) : null}
        <Button
          size="compact"
          variant={state.control ? "outline" : "default"}
          disabled={!state.connected}
          onClick={() => (state.control ? viewer.current?.release() : viewer.current?.take())}
        >
          {state.control ? gt`Release` : gt`Take control`}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={muted ? gt`Unmute` : gt`Mute`}
          onClick={() => {
            viewer.current?.audio(muted);
            setMuted(!muted);
          }}
        >
          {muted ? <VolumeX /> : <Volume2 />}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={popup ? gt`Return to thread` : gt`Open in separate window`}
          disabled={pendingCapture}
          onClick={() => void popOut()}
        >
          <PictureInPicture2 />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Full screen`}
          onClick={(event) => {
            const doc = event.currentTarget.ownerDocument;

            if (doc.fullscreenElement) void doc.exitFullscreen();
            else void event.currentTarget.parentElement?.parentElement?.requestFullscreen();
          }}
        >
          <Maximize />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Desktop tools`}
          aria-expanded={tools}
          onClick={() => setTools(!tools)}
        >
          <MoreHorizontal />
        </Button>
      </div>
      {launchError ? (
        <p role="alert" className="px-2 text-destructive">
          {launchError}
        </p>
      ) : null}
      {error ? (
        <div role="alert" className="flex items-center gap-2 px-2 text-destructive">
          {error}
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Dismiss`}
            onClick={() => setError(null)}
          >
            <X />
          </Button>
        </div>
      ) : null}
      {tools ? (
        <div className="max-h-[45%] shrink-0 space-y-2 overflow-auto border-y p-2">
          <div className="flex flex-wrap items-center gap-1">
            <Button variant="outline" size="compact" onClick={() => setActual(!actual)}>
              <Monitor />
              {actual ? gt`Fit` : gt`Actual pixels`}
            </Button>
            {[
              [1280, 720],
              [1600, 900],
              [1920, 1080],
            ].map(([width = 1280, height = 720]) => (
              <Button
                variant="ghost"
                size="compact"
                key={width}
                disabled={!state.control}
                onClick={() => viewer.current?.input({ type: "resize", width, height })}
              >
                {width} × {height}
              </Button>
            ))}
            <Button
              variant="outline"
              size="compact"
              disabled={!state.connected || !!capture}
              onClick={screenshot}
            >
              <Camera />
              <T>Screenshot</T>
            </Button>
            {!recording ? (
              <Button
                variant="outline"
                size="compact"
                disabled={!state.connected || !!capture}
                onClick={toggleRecording}
              >
                <Circle />
                <T>Record</T>
              </Button>
            ) : null}
          </div>
          <fieldset disabled={!state.control} className="space-y-2">
            <div className="flex flex-wrap gap-1">
              {Object.entries({
                "Alt+Tab": ["AltLeft", "Tab"],
                "Alt+F4": ["AltLeft", "F4"],
                "Ctrl+Esc": ["ControlLeft", "Escape"],
                "Ctrl+Alt+T": ["ControlLeft", "AltLeft", "KeyT"],
                "Ctrl+S": ["ControlLeft", "KeyS"],
                "Ctrl+Shift+S": ["ControlLeft", "ShiftLeft", "KeyS"],
                Super: ["MetaLeft"],
              }).map(([label, codes]) => (
                <Button variant="outline" size="xs" key={label} onClick={() => shortcut(codes)}>
                  {label}
                </Button>
              ))}
            </div>
            <div className="flex items-center gap-1">
              <Input
                size="compact"
                placeholder={gt`Type international text`}
                value={international}
                onChange={(e) => setInternational(e.target.value)}
              />
              <Button
                variant="outline"
                size="compact"
                disabled={!international}
                onClick={() => {
                  viewer.current?.input({ type: "text", text: international });
                  setInternational("");
                }}
              >
                <T>Type</T>
              </Button>
            </div>
            <div className="flex flex-wrap gap-1">
              <Button
                variant="outline"
                size="compact"
                onClick={async () => {
                  const send = viewer.current?.prepareTransfer();

                  try {
                    const text = await navigator.clipboard.readText();
                    send?.({ type: "paste", text });
                  } catch {
                    setError(gt`Clipboard access denied.`);
                  }
                }}
              >
                <T>Send clipboard</T>
              </Button>
              <Button
                variant="outline"
                size="compact"
                onClick={() => viewer.current?.input({ type: "copy" })}
              >
                <T>Read clipboard</T>
              </Button>
            </div>
            {clipboard !== null ? (
              <div className="flex items-center gap-1">
                <span className="min-w-0 flex-1 truncate">{clipboard}</span>
                <Button
                  size="compact"
                  onClick={async () => {
                    await navigator.clipboard.writeText(clipboard);
                    setClipboard(null);
                  }}
                >
                  <T>Copy</T>
                </Button>
                <Button size="compact" variant="ghost" onClick={() => setClipboard(null)}>
                  <T>Discard</T>
                </Button>
              </div>
            ) : null}
            <p className="text-muted-foreground">
              <T>Transfer one file at a time through Desktop/Transfers.</T>
            </p>
            <Input
              type="file"
              size="compact"
              nativeInput
              aria-label={gt`Upload to desktop`}
              onChange={(e) => {
                const file = e.target.files?.[0];

                if (file) void upload(file);
                e.target.value = "";
              }}
            />
            <div className="flex items-center gap-1">
              <Input
                size="compact"
                value={fileName}
                placeholder={gt`File name in Transfers`}
                onChange={(e) => setFileName(e.target.value)}
              />
              <Button
                size="compact"
                variant="outline"
                disabled={!fileName.trim()}
                onClick={() => viewer.current?.input({ type: "download", name: fileName.trim() })}
              >
                <T>Download</T>
              </Button>
            </div>
          </fieldset>
        </div>
      ) : null}
      {recording ? (
        <div className="px-2">
          <Button size="compact" variant="destructive" onClick={toggleRecording}>
            <Square />
            <T>Stop recording</T>
          </Button>
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1 overflow-auto scrollbar-gutter-both bg-black">
        <div className="flex size-full">
          <canvas
            ref={canvas}
            data-keybinding-capture
            tabIndex={0}
            aria-label={gt`Desktop screen`}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            className={
              actual
                ? "m-auto max-w-none shrink-0 touch-none focus:outline-none"
                : "m-auto max-h-full max-w-full shrink-0 touch-none focus:outline-none"
            }
          />
        </div>
        {!state.connected ? (
          <div className="absolute inset-0 grid place-items-center bg-black/70 text-white">
            <Button variant="outline" size="compact" onClick={() => viewer.current?.reconnect()}>
              <T>Disconnected · Reconnect</T>
            </Button>
          </div>
        ) : null}
        {capture ? (
          <CaptureReview
            file={capture}
            onAttachFile={onAttachFile}
            dismiss={() => setCapture(null)}
          />
        ) : null}
      </div>
      <div className="flex items-center gap-2 px-2 pb-2 text-muted-foreground">
        {state.control ? (
          <span>{focused ? gt`Keyboard controls the desktop` : gt`Click the desktop to type`}</span>
        ) : (
          <span>{state.owner ? gt`Another viewer has control` : gt`Watching`}</span>
        )}
        <span className="ml-auto">
          {session.width} × {session.height}
        </span>
      </div>
    </div>
  );

  if (!popup) return content;

  return (
    <div className="p-3">
      <Button variant="outline" size="compact" onClick={() => popup.close()}>
        <T>Return to thread</T>
      </Button>
      {createPortal(content, popup.document.body)}
    </div>
  );
}
