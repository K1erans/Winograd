import { deviceDesktopLabels } from "@t3tools/client-runtime/test-desktop/mobile";
import {
  createDesktopViewer,
  disconnectedDesktop,
  type DesktopViewer,
} from "@t3tools/client-runtime/test-desktop/viewer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopAction,
  DesktopCommandResult,
  DeviceDesktopStatus,
} from "@t3tools/contracts/testDesktop";
import { T, useGT, useMessages } from "gt-react";
import { Maximize } from "lucide-react";
import { use, useEffect, useRef, useState, type RefObject } from "react";
import { Input } from "~/components/ui/input";
import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { DesktopSetupButton } from "./DesktopSetupButton";
import { DesktopStreamStats } from "./DesktopStreamStats";
import { toggleDocumentFullscreen } from "./DesktopScreen";
import { DesktopChrome, FullscreenBar } from "./FullscreenBar";
import { DesktopKeyboard, DesktopKeyboardButton } from "./DesktopKeyboard";
import { useDesktopKeyboardLock } from "./keyboardLock";
import { desktopUrl } from "~/state/testDesktop";

type DeviceAction = Extract<
  DesktopAction,
  {
    kind:
      | "deviceStatus"
      | "deviceAccess"
      | "deviceRequest"
      | "deviceApprove"
      | "deviceDeny"
      | "deviceRevoke"
      | "deviceConnect";
  }
>;

export function DeviceDesktop({
  host,
  environmentId,
  error,
  pending,
  run,
}: {
  host: string;
  environmentId: EnvironmentId;
  error: string | null;
  pending: boolean;
  run: (action: DeviceAction) => Promise<DesktopCommandResult | null>;
}) {
  const l = deviceDesktopLabels(useMessages());
  const [status, setStatus] = useState<DeviceDesktopStatus>();
  const [stream, setStream] = useState<{ id: string; display: string; dropped?: boolean }>();
  const [ended, setEnded] = useState(false);
  const [revoking, setRevoking] = useState<string>();
  const visibility = useRef(0);
  const root = useRef<HTMLDivElement>(null);
  const { poppedOut } = use(DesktopChrome);

  const request = useStableCallback(async (action: DeviceAction) => {
    const epoch = visibility.current;
    setEnded(false);
    setRevoking(undefined);
    const result = await run(action);

    if (action.kind === "deviceConnect" && visibility.current !== epoch) return;
    setStatus(result?.device);

    if (action.kind !== "deviceConnect") return;
    const hidden = (root.current?.ownerDocument ?? document).hidden;

    setStream(
      result?.id?.startsWith("device-") && !hidden
        ? { id: result.id, display: action.display }
        : undefined,
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Inspect this host when the user opens Device Desktop, without requesting a stream.
  useEffect(() => {
    void request({ kind: "deviceStatus" });

    return () => {
      visibility.current++;
    };
  }, [request]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow the visibility of whichever window shows the panel now.
  useEffect(() => {
    const doc = root.current?.ownerDocument;

    function changed() {
      visibility.current++;
    }

    doc?.addEventListener("visibilitychange", changed);

    return () => doc?.removeEventListener("visibilitychange", changed);
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Popping the panel out moves this view to another window, so listen on its new document.
    poppedOut,
  ]);

  if (stream)
    return (
      <DeviceScreen
        root={root}
        host={host}
        environmentId={environmentId}
        id={stream.id}
        display={stream.display}
        dropped={!!stream.dropped}
        pending={pending}
        drop={() => setStream((current) => current && { ...current, dropped: true })}
        reconnect={() => void request({ kind: "deviceConnect", display: stream.display })}
        disconnect={() => {
          setStream(undefined);
          setStatus(undefined);
          setEnded(true);
        }}
      />
    );

  return (
    <div ref={root} className="flex flex-col gap-3 overflow-y-auto px-3 pb-3">
      <div className="rounded-lg border p-3">
        {status?.display ? (
          <p className="mb-1 font-medium wrap-anywhere">
            {host} · {status.display}
          </p>
        ) : null}
        <p className="text-muted-foreground">{l.warning}</p>
      </div>
      <div role="status" className="space-y-2">
        {ended ? <p>{l.ended}</p> : null}
        {status && status.remote !== "pending" ? <p>{l.status[status.status]}</p> : null}
        {status?.detail ? (
          <p className="text-muted-foreground wrap-anywhere">{status.detail}</p>
        ) : null}
        {status?.remote === "pending" ? <p>{l.pendingAccess}</p> : null}
        {status?.code && status.status !== "unavailable" && status.status !== "denied" ? (
          <p>
            {l.code} <strong className="ml-1 font-mono select-text">{status.code}</strong>
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {status?.status === "unavailable" ? (
          <DesktopSetupButton environmentId={environmentId} device />
        ) : null}
        {status?.remote === "available" ? (
          <Button
            size="compact"
            disabled={pending}
            onClick={() => void request({ kind: "deviceRequest" })}
          >
            {l.requestAccess}
          </Button>
        ) : null}
        {status?.status === "ready" && status.display ? (
          <Button
            size="compact"
            disabled={pending}
            onClick={() => void request({ kind: "deviceConnect", display: status.display })}
          >
            {l.connect}
          </Button>
        ) : null}
        {status &&
        status.remote !== "pending" &&
        (["disabled", "approval", "ready"].includes(status.status) ||
          (status.status === "unavailable" && (status.display || status.revokeOnly))) ? (
          <Button
            size="compact"
            variant={status.status === "ready" ? "outline" : "default"}
            disabled={pending}
            onClick={() => void request({ kind: "deviceAccess" })}
          >
            {l.permissions}
          </Button>
        ) : null}
        <Button
          size="compact"
          variant="outline"
          disabled={pending}
          onClick={() => void request({ kind: "deviceStatus" })}
        >
          {l.check}
        </Button>
      </div>
      {status?.requests ? (
        <section className="space-y-2 border-t pt-3">
          <h3 className="font-medium">
            {l.reviewAccess} ({status.requests.length})
          </h3>
          {status.requests.map((item) => (
            <form
              key={item.id}
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                const code = String(new FormData(event.currentTarget).get("code") ?? "");
                event.currentTarget.reset();
                void request({ kind: "deviceApprove", id: item.id, code });
              }}
            >
              <strong className="wrap-anywhere">{item.name}</strong>
              <p>{l.approvalWarning}</p>
              <Input
                name="code"
                required
                autoComplete="off"
                maxLength={16}
                aria-label={l.code}
                placeholder={l.code}
              />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" size="compact" disabled={pending}>
                  {l.approveAccess}
                </Button>
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  disabled={pending}
                  onClick={() => void request({ kind: "deviceDeny", id: item.id })}
                >
                  {l.denyAccess}
                </Button>
              </div>
            </form>
          ))}
        </section>
      ) : null}
      {status?.clients?.length ? (
        <section className="space-y-2 border-t pt-3">
          <h3 className="font-medium">{l.trustedClients}</h3>
          {status.clients.map((client) => (
            <div key={client.id} className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 wrap-anywhere">
                  {client.name}
                  {client.current ? " · " + l.currentClient : ""}
                </span>
                {revoking !== client.id ? (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={pending}
                    onClick={() => setRevoking(client.id)}
                  >
                    {l.revokeClient}
                  </Button>
                ) : null}
              </div>
              {revoking === client.id ? (
                <>
                  <p className="text-muted-foreground">{l.revokeWarning}</p>
                  <div className="flex gap-2">
                    <Button
                      size="compact"
                      variant="outline"
                      disabled={pending}
                      onClick={() => setRevoking(undefined)}
                    >
                      {l.cancelRevoke}
                    </Button>
                    <Button
                      size="compact"
                      variant="destructive"
                      disabled={pending}
                      onClick={() => void request({ kind: "deviceRevoke", id: client.id })}
                    >
                      {l.revokeClient}
                    </Button>
                  </div>
                </>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}

function DeviceScreen({
  root,
  host,
  environmentId,
  id,
  display,
  dropped,
  pending,
  drop,
  reconnect,
  disconnect,
}: {
  root: RefObject<HTMLDivElement | null>;
  host: string;
  environmentId: EnvironmentId;
  id: string;
  display: string;
  dropped: boolean;
  pending: boolean;
  drop: () => void;
  reconnect: () => void;
  disconnect: () => void;
}) {
  const l = deviceDesktopLabels(useMessages());
  const gt = useGT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewer = useRef<DesktopViewer | null>(null);
  const viewerDocument = useRef<Document | null>(null);
  const [state, setState] = useState(disconnectedDesktop);
  const [error, setError] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const stop = useStableCallback(drop);
  const textLimit = useStableCallback(() => setError(l.textLimit));
  const { fullscreen, poppedOut } = use(DesktopChrome);
  const locked = useDesktopKeyboardLock(canvas, state.control);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A one-use grant belongs to this visible canvas and must be dropped on unmount.
  useEffect(() => {
    if (!canvas.current) return;

    const client = createDesktopViewer({
      video: true,
      canvas: canvas.current,
      access: () => desktopUrl(environmentId, id),
      onState(next) {
        setState(next);

        if (!next.control) setKeyboard(false);
      },
      onError: setError,
      device: { disconnect: stop, textLimit },
    });

    client.trackpad(true);
    viewer.current = client;
    viewerDocument.current = canvas.current.ownerDocument;

    return () => {
      client.dispose();
      viewer.current = null;
    };
  }, [environmentId, id, stop, textLimit]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The viewer only watches the window it started in; re-check visibility when the window now showing it changes.
  useEffect(() => {
    const doc = canvas.current?.ownerDocument;
    const sync = () => viewer.current?.visible(true);

    if (!doc || doc === viewerDocument.current) return;
    doc.addEventListener("visibilitychange", sync);

    return () => doc.removeEventListener("visibilitychange", sync);
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A reconnect starts a new viewer and popping the panel out moves the canvas, so listen on its new document.
    id,
    poppedOut,
  ]);

  const control = (
    <Button
      size="compact"
      variant="outline"
      disabled={!state.connected}
      onClick={() => (state.control ? viewer.current?.release() : viewer.current?.take())}
    >
      {state.control ? gt`Release` : gt`Take control`}
    </Button>
  );

  const keys = state.control ? (
    <DesktopKeyboardButton open={keyboard} onOpenChange={setKeyboard} />
  ) : null;

  return (
    <div
      ref={root}
      className="relative flex min-h-0 flex-1 flex-col gap-2 bg-background text-xs text-foreground"
    >
      {fullscreen ? (
        <FullscreenBar title={host + " · " + display} locked={locked}>
          {control}
          {keys}
          <Button size="compact" onClick={disconnect}>
            {l.disconnect}
          </Button>
        </FullscreenBar>
      ) : null}
      <div hidden={fullscreen} className="flex flex-wrap items-center gap-1 px-2">
        <span className="min-w-28 flex-1 wrap-anywhere font-medium">
          {l.device} · {host} · <span className="inline-block max-w-full">{display}</span>
        </span>
        {control}
        {keys}
        {document.fullscreenEnabled ? (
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
        <Button size="compact" onClick={disconnect}>
          {l.disconnect}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="px-2 text-destructive">
          {error}
        </p>
      ) : null}
      <div
        className={cn(
          "relative flex min-h-0 flex-1 overflow-auto scrollbar-gutter-both bg-black",
          fullscreen && "pt-2",
        )}
      >
        <canvas
          ref={canvas}
          tabIndex={0}
          data-keybinding-capture
          aria-label={gt`Desktop screen`}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          // The host's size arrives with the first frame; hide the default-sized canvas until then.
          className={cn(
            "m-auto max-h-full max-w-full shrink-0 touch-none focus:outline-none",
            !state.connected && "invisible",
          )}
        />
        {dropped ? (
          <div className="absolute inset-0 grid place-items-center bg-black/70 text-white">
            <Button variant="outline" size="compact" disabled={pending} onClick={reconnect}>
              <T>Disconnected · Reconnect</T>
            </Button>
          </div>
        ) : null}
      </div>
      {keyboard && state.control ? (
        <DesktopKeyboard input={(event) => viewer.current?.input(event)} />
      ) : null}
      <div
        hidden={fullscreen}
        className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 pb-2 text-muted-foreground"
      >
        <span>
          {dropped
            ? l.ended
            : !state.connected
              ? l.connecting
              : state.control
                ? focused
                  ? gt`Keyboard controls the desktop`
                  : gt`Click the desktop to type`
                : state.owner
                  ? gt`Another viewer has control`
                  : gt`Watching`}
        </span>
        <DesktopStreamStats state={state} />
      </div>
    </div>
  );
}
