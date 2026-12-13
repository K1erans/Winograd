import type { DesktopViewerState } from "@t3tools/client-runtime/test-desktop/viewer";
import { T, useGT, useLocale, Var } from "gt-react";
import { useState } from "react";

export function DesktopStreamStats({ state }: { readonly state: DesktopViewerState }) {
  const locale = useLocale();
  const gt = useGT();
  const [open, setOpen] = useState(false);

  if (state.latency === null || (!state.codec && !state.idle)) return null;

  const rate = state.videoMbps.toLocaleString(locale, {
    style: "unit",
    unit: "megabit-per-second",
    maximumFractionDigits: 2,
  });

  return (
    // The panel can be popped out into another window, so the overlay stays in this element.
    <span className="relative">
      <button
        type="button"
        aria-expanded={open}
        className="whitespace-nowrap text-muted-foreground tabular-nums hover:text-foreground"
        onClick={() => setOpen((value) => !value)}
      >
        {state.idle ? (
          gt({ context: "desktop stream status, the screen is not changing" })`idle`
        ) : (
          <>
            {state.codec} · {rate} ·{" "}
            <T>
              <Var>{state.frameAgeMs ?? state.latency}</Var> ms · <Var>{state.fps}</Var> fps
            </T>
          </>
        )}
      </button>
      {open ? <DesktopStreamDiagnostics state={state} /> : null}
    </span>
  );
}

function DesktopStreamDiagnostics({ state }: { readonly state: DesktopViewerState }) {
  const locale = useLocale();
  const gt = useGT();
  const diagnostics = state.diagnostics;
  const server = diagnostics?.server ?? null;
  const missing = "–";

  const ms = (value: number | null | undefined) =>
    value == null
      ? missing
      : value.toLocaleString(locale, {
          style: "unit",
          unit: "millisecond",
          maximumFractionDigits: 1,
        });

  const fps = (value: number | undefined) =>
    value === undefined ? missing : gt`${{ fps: Math.round(value) }} fps`;

  const rows: readonly (readonly [string, string])[] = [
    [gt`Capture rate`, fps(server?.captureFps)],
    [gt`Encode rate`, fps(server?.encodeFps)],
    [
      gt`Target bitrate`,
      server
        ? server.bitrateKbps.toLocaleString(locale, {
            style: "unit",
            unit: "kilobit-per-second",
            maximumFractionDigits: 0,
          })
        : missing,
    ],
    [gt`Send window`, server ? server.window.toLocaleString(locale) : missing],
    [
      gt`Half resolution`,
      server
        ? server.reduced
          ? gt({ context: "half resolution is on" })`Yes`
          : gt({ context: "half resolution is off" })`No`
        : missing,
    ],
    [gt`Capture path`, server?.capturePath ?? missing],
    [gt`Decode time`, ms(diagnostics?.decodeMs)],
    [gt`Paint time`, ms(diagnostics?.paintMs)],
    [gt`Frame age`, ms(state.frameAgeMs)],
    [gt`Round trip`, ms(diagnostics?.rttMs)],
  ];

  return (
    <dl
      aria-label={gt`Stream diagnostics`}
      className="absolute right-0 bottom-full z-10 mb-1 grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 whitespace-nowrap rounded-md border bg-popover p-2 text-popover-foreground tabular-nums shadow-md"
    >
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="text-right">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
