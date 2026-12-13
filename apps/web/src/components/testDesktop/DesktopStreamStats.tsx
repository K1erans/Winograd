import type { DesktopViewerState } from "@t3tools/client-runtime/test-desktop/viewer";
import { T, useLocale, Var } from "gt-react";

export function DesktopStreamStats({ state }: { readonly state: DesktopViewerState }) {
  const locale = useLocale();

  if (state.latency === null || !state.codec) return null;

  const rate = state.videoMbps.toLocaleString(locale, {
    style: "unit",
    unit: "megabit-per-second",
    maximumFractionDigits: 2,
  });

  return (
    <span className="whitespace-nowrap text-muted-foreground tabular-nums">
      {state.codec} · {rate} ·{" "}
      <T>
        <Var>{state.latency}</Var> ms · <Var>{state.fps}</Var> fps
      </T>
    </span>
  );
}
