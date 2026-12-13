import { deviceDesktopLabels } from "@t3tools/client-runtime/test-desktop/mobile";
import {
  createDesktopViewer,
  disconnectedDesktop,
  type DesktopViewer,
} from "@t3tools/client-runtime/test-desktop/viewer";
import type {
  DesktopAction,
  DesktopCommandResult,
  DeviceDesktopStatus,
  EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { Maximize } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";
import { DesktopSetupButton } from "./DesktopSetupButton";
import { DesktopStreamStats } from "./DesktopStreamStats";
import { desktopUrl } from "~/state/testDesktop";

type DeviceAction = Extract<
  DesktopAction,
  { kind: "deviceStatus" | "deviceAccess" | "deviceConnect" }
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
  const [stream, setStream] = useState<{ id: string; display: string }>();
  const [ended, setEnded] = useState(false);
  const visibility = useRef(0);

  const request = useStableCallback(async (action: DeviceAction) => {
    const epoch = visibility.current;
    setEnded(false);
    const result = await run(action);

    if (action.kind === "deviceConnect" && visibility.current !== epoch) return;
    setStatus(result?.device);

    if (action.kind === "deviceConnect" && result?.id?.startsWith("device-") && !document.hidden) {
      setStream({ id: result.id, display: action.display });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Inspect this host when the user opens Device Desktop, without requesting a stream.
  useEffect(() => {
    void request({ kind: "deviceStatus" });

    function changed() {
      visibility.current++;
    }

    document.addEventListener("visibilitychange", changed);

    return () => {
      document.removeEventListener("visibilitychange", changed);
      changed();
    };
  }, [request]);

  if (stream)
    return (
      <DeviceScreen
        host={host}
        environmentId={environmentId}
        id={stream.id}
        display={stream.display}
        disconnect={() => {
          setStream(undefined);
          setStatus(undefined);
          setEnded(true);
        }}
      />
    );

  return (
    <div className="flex flex-col gap-3 overflow-y-auto px-3 pb-3">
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
        {status ? <p>{l.status[status.status]}</p> : null}
        {status?.detail ? (
          <p className="text-muted-foreground wrap-anywhere">{status.detail}</p>
        ) : null}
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
    </div>
  );
}

function DeviceScreen({
  host,
  environmentId,
  id,
  display,
  disconnect,
}: {
  host: string;
  environmentId: EnvironmentId;
  id: string;
  display: string;
  disconnect: () => void;
}) {
  const l = deviceDesktopLabels(useMessages());
  const gt = useGT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewer = useRef<DesktopViewer | null>(null);
  const [state, setState] = useState(disconnectedDesktop);
  const [error, setError] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const stop = useStableCallback(disconnect);
  const textLimit = useStableCallback(() => setError(l.textLimit));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A one-use grant belongs to this visible canvas and must be dropped on unmount.
  useEffect(() => {
    if (!canvas.current) return;

    const client = createDesktopViewer({
      video: true,
      canvas: canvas.current,
      access: () => desktopUrl(environmentId, id),
      onState: setState,
      onError: setError,
      device: { disconnect: stop, textLimit },
    });

    viewer.current = client;

    return () => {
      client.dispose();
      viewer.current = null;
    };
  }, [environmentId, id, stop, textLimit]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 bg-background text-xs text-foreground">
      <div className="flex flex-wrap items-center gap-1 px-2">
        <span className="min-w-28 flex-1 wrap-anywhere font-medium">
          {l.device} · {host} · <span className="inline-block max-w-full">{display}</span>
        </span>
        <Button
          size="compact"
          variant="outline"
          disabled={!state.connected}
          onClick={() => (state.control ? viewer.current?.release() : viewer.current?.take())}
        >
          {state.control ? gt`Release` : gt`Take control`}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Full screen`}
          onClick={(event) => {
            if (document.fullscreenElement) void document.exitFullscreen();
            else void event.currentTarget.parentElement?.parentElement?.requestFullscreen();
          }}
        >
          <Maximize />
        </Button>
        <Button size="compact" onClick={disconnect}>
          {l.disconnect}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="px-2 text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex min-h-0 flex-1 overflow-auto scrollbar-gutter-both bg-black">
        <canvas
          ref={canvas}
          tabIndex={0}
          data-keybinding-capture
          aria-label={gt`Desktop screen`}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          className="m-auto max-h-full max-w-full shrink-0 touch-none focus:outline-none"
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2 pb-2 text-muted-foreground">
        <span>
          {!state.connected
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
