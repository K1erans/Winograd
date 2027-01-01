import { pressDesktopKey } from "@t3tools/client-runtime/test-desktop/keys";
import { deviceDesktopLabels } from "@t3tools/client-runtime/test-desktop/mobile";
import {
  createDesktopViewer,
  disconnectedDesktop,
  type DesktopViewer,
} from "@t3tools/client-runtime/test-desktop/viewer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopSession } from "@t3tools/contracts/testDesktop";
import { T, useGT, useMessages } from "gt-react";
import {
  Camera,
  ChevronLeft,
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
import { use, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { readFileAsDataUrl } from "~/lib/imageCompression";
import { cn } from "~/lib/utils";
import { desktopUrl } from "~/state/testDesktop";
import { useStableCallback } from "~/hooks/useStableCallback";
import { DesktopStreamStats } from "./DesktopStreamStats";
import { CaptureReview } from "./CaptureReview";
import { DesktopChrome, FullscreenBar } from "./FullscreenBar";
import { DesktopKeyboard, DesktopKeyboardButton } from "./DesktopKeyboard";
import { useDesktopKeyboardLock } from "./keyboardLock";
import { useDesktopWindow } from "./useDesktopWindow";

export type AttachFile = (read: () => Promise<File>, attached?: () => void) => Promise<void>;

export function toggleDocumentFullscreen(element: Element) {
  const doc = element.ownerDocument;
  const change = doc.fullscreenElement ? doc.exitFullscreen() : element.requestFullscreen();
  change.catch(() => undefined);
}

export function DesktopScreen({
  session,
  environmentId,
  visible,
  onAttachFile,
  onCapture,
  onManage,
}: {
  readonly onCapture: (id: string, active: boolean) => void;
  readonly onManage: () => void;
  readonly session: DesktopSession;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly onAttachFile: AttachFile | undefined;
}) {
  const gt = useGT();
  const l = deviceDesktopLabels(useMessages());
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewer = useRef<DesktopViewer | null>(null);
  const viewerDocument = useRef<Document | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const [state, setState] = useState(disconnectedDesktop);
  const [lost, setLost] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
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
  const { fullscreen, poppedOut, onPoppedOut } = use(DesktopChrome);

  const { popup, open } = useDesktopWindow(() => {
    setMuted(true);
    onPoppedOut(false);
  });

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

    let connected = false;

    const client = createDesktopViewer({
      video: true,
      canvas: screen,
      access: () => desktopUrl(environmentId, id),
      onState(next) {
        setState(next);

        if (next.connected) connected = true;
        // Only a connection that was up can be lost; until then the first connect is pending.
        setLost(connected && !next.connected);

        if (!next.control) {
          setClipboard(null);
          setKeyboard(false);
        }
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

    client.trackpad(true);
    viewer.current = client;
    viewerDocument.current = screen.ownerDocument;
    updateVisibility();

    return () => {
      const active = recorder.current;

      if (active && active.state !== "inactive") active.stop();
      client.dispose();
      viewer.current = null;
    };
  }, [environmentId, id, popup, updateVisibility]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Stop requesting frames while the panel or the window now showing the canvas is hidden.
  useEffect(() => {
    const doc = canvas.current?.ownerDocument;
    const sync = () => viewer.current?.visible(visible || !!popup);
    sync();

    // The viewer listens on the document it was created in; popping the panel out moves the canvas.
    if (!doc || doc === viewerDocument.current) return;
    doc.addEventListener("visibilitychange", sync);

    return () => doc.removeEventListener("visibilitychange", sync);
  }, [
    visible,
    popup,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Popping the panel out moves the canvas to another window, so listen on its new document.
    poppedOut,
  ]);
  const locked = useDesktopKeyboardLock(canvas, state.control, popup);

  async function popOut() {
    if (popup) {
      popup.close();

      return;
    }

    if (!canvas.current) return;

    const child = await open(session.name);

    if (child) {
      setMuted(true);
      onPoppedOut(true);
    } else if (child === null)
      setError(gt`Allow pop-ups to open the desktop in a separate window.`);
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

    if (client) pressDesktopKey(client.input, codes.slice(0, -1), codes.at(-1) ?? "");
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

  const control = (
    <Button
      size="compact"
      variant={state.control ? "outline" : "default"}
      disabled={!state.connected}
      onClick={() => (state.control ? viewer.current?.release() : viewer.current?.take())}
    >
      {state.control ? gt`Release` : gt`Take control`}
    </Button>
  );

  const keys = state.control ? (
    <DesktopKeyboardButton open={keyboard} onOpenChange={setKeyboard} />
  ) : null;

  const mute = (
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
  );

  const bare = fullscreen && visible && !popup;
  // QEMU draws a machine desktop, so it has no guest helper for audio, resizing or files.
  const machine = !!session.machine;

  const content = (
    <div className="relative flex size-full min-h-0 min-w-0 flex-1 flex-col gap-1 overflow-hidden bg-background text-xs text-foreground">
      {bare ? (
        <FullscreenBar title={session.name} locked={locked}>
          {control}
          {keys}
          {machine ? null : mute}
          <Button size="compact" variant="ghost" disabled={pendingCapture} onClick={onManage}>
            <ChevronLeft />
            {gt`Manage desktops`}
          </Button>
        </FullscreenBar>
      ) : null}
      <div hidden={bare} className="flex flex-wrap items-center gap-1 px-2">
        <span className="min-w-12 flex-1 truncate font-medium">
          {session.name} · {session.build}
        </span>
        {control}
        {keys}
        {machine ? null : mute}
        {/* Browsers block a window opened by the main window from a click inside the pop-out. */}
        {popup || !poppedOut ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={popup ? gt`Return to thread` : gt`Open in separate window`}
            disabled={pendingCapture}
            onClick={() => void popOut()}
          >
            <PictureInPicture2 />
          </Button>
        ) : null}
        {(popup?.document ?? document).fullscreenEnabled ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Full screen`}
            onClick={(event) => {
              const element = event.currentTarget.parentElement?.parentElement;

              if (element) toggleDocumentFullscreen(element);
            }}
          >
            <Maximize />
          </Button>
        ) : null}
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
      {tools && !bare ? (
        <div className="max-h-[45%] shrink-0 space-y-2 overflow-auto border-y p-2">
          <div className="flex flex-wrap items-center gap-1">
            <Button variant="outline" size="compact" onClick={() => setActual(!actual)}>
              <Monitor />
              {actual ? gt`Fit` : gt`Actual pixels`}
            </Button>
            {(machine
              ? []
              : [
                  [1280, 720],
                  [1600, 900],
                  [1920, 1080],
                ]
            ).map(([width = 1280, height = 720]) => (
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
                "Ctrl+Alt+Del": ["ControlLeft", "AltLeft", "Delete"],
                "Alt+Tab": ["AltLeft", "Tab"],
                "Alt+F4": ["AltLeft", "F4"],
                "Ctrl+Esc": ["ControlLeft", "Escape"],
                "Ctrl+Alt+T": ["ControlLeft", "AltLeft", "KeyT"],
                "Ctrl+S": ["ControlLeft", "KeyS"],
                "Ctrl+Shift+S": ["ControlLeft", "ShiftLeft", "KeyS"],
                Super: ["MetaLeft"],
              })
                .filter(([label]) => machine || label !== "Ctrl+Alt+Del")
                .map(([label, codes]) => (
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
                onClick={async (event) => {
                  const send = viewer.current?.prepareTransfer();
                  const owner = event.currentTarget.ownerDocument.defaultView ?? window;

                  try {
                    const text = await owner.navigator.clipboard.readText();
                    send?.({ type: "paste", text });
                  } catch {
                    setError(gt`Clipboard access denied.`);
                  }
                }}
              >
                {machine ? gt`Type clipboard` : gt`Send clipboard`}
              </Button>
              {machine ? null : (
                <Button
                  variant="outline"
                  size="compact"
                  onClick={() => viewer.current?.input({ type: "copy" })}
                >
                  <T>Read clipboard</T>
                </Button>
              )}
            </div>
            {clipboard !== null ? (
              <div className="flex items-center gap-1">
                <span className="min-w-0 flex-1 truncate">{clipboard}</span>
                <Button
                  size="compact"
                  onClick={async (event) => {
                    const owner = event.currentTarget.ownerDocument.defaultView ?? window;

                    try {
                      await owner.navigator.clipboard.writeText(clipboard);
                      setClipboard(null);
                    } catch {
                      setError(gt`Clipboard access denied.`);
                    }
                  }}
                >
                  <T>Copy</T>
                </Button>
                <Button size="compact" variant="ghost" onClick={() => setClipboard(null)}>
                  <T>Discard</T>
                </Button>
              </div>
            ) : null}
            {machine ? (
              <p className="text-muted-foreground">
                <T>
                  This desktop runs its own operating system, so file transfers are unavailable.
                </T>
              </p>
            ) : (
              <>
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
                    onClick={() =>
                      viewer.current?.input({ type: "download", name: fileName.trim() })
                    }
                  >
                    <T>Download</T>
                  </Button>
                </div>
              </>
            )}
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
      <div
        className={cn(
          "relative min-h-0 flex-1 overflow-auto scrollbar-gutter-both bg-black",
          bare && "pt-2",
        )}
      >
        <div className="flex size-full">
          <canvas
            ref={canvas}
            width={session.width}
            height={session.height}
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
            {lost ? (
              <Button variant="outline" size="compact" onClick={() => viewer.current?.reconnect()}>
                <T>Disconnected · Reconnect</T>
              </Button>
            ) : (
              <span role="status" className="text-white/70">
                {l.connecting}
              </span>
            )}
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
      {keyboard && state.control ? (
        <DesktopKeyboard input={(event) => viewer.current?.input(event)} />
      ) : null}
      <div
        hidden={bare}
        className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pb-2 text-muted-foreground"
      >
        {state.control ? (
          <span>{focused ? gt`Keyboard controls the desktop` : gt`Click the desktop to type`}</span>
        ) : (
          <span>{state.owner ? gt`Another viewer has control` : gt`Watching`}</span>
        )}
        <span className="ml-auto whitespace-nowrap tabular-nums">
          {session.width} × {session.height}
        </span>
        <DesktopStreamStats state={state} />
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
