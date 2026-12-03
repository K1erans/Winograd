import { Fragment } from "react";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import type { PullRequestChangeBreakdown } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";

const KIND_LABELS = {
  code: msg("Code", { $context: "kind of changed file" }),
  tests: msg("Tests", { $context: "kind of changed file" }),
  mocks: msg("Mocks", { $context: "kind of changed file" }),
  generated: msg("Generated", { $context: "kind of changed file" }),
  docs: msg("Docs", { $context: "kind of changed file" }),
} satisfies Record<keyof NonNullable<PullRequestChangeBreakdown>, string>;

// SAFETY: KIND_LABELS is a literal with no other own keys than the ones its type declares.
const KINDS = Object.keys(KIND_LABELS) as Array<keyof typeof KIND_LABELS>;

/** Each kind's colour in a breakdown bar, and its key in a grid that shows swatches. */
export const CHANGE_KIND_SWATCH_CLASS = {
  code: "bg-foreground/60",
  tests: "bg-info",
  mocks: "bg-info/45",
  generated: "bg-muted-foreground/30",
  docs: "bg-warning/70",
} satisfies Record<keyof NonNullable<PullRequestChangeBreakdown>, string>;

type DiffTotals = { additions: number; deletions: number };

export function ChangeBreakdownGrid({
  breakdown,
  total,
  swatches = false,
  fill = false,
  comments,
}: {
  breakdown: NonNullable<PullRequestChangeBreakdown>;
  total?: DiffTotals;
  swatches?: boolean;
  /** Stretch to the container so narrow cards wrap labels instead of overflowing. */
  fill?: boolean;
  /** Comment lines within code, shown under it as approximate. */
  comments?: DiffTotals;
}) {
  const gt = useGT();
  const m = useMessages();

  return (
    <div
      className={cn(
        "grid gap-y-1 py-0.5 font-mono tabular-nums",
        fill
          ? "grid-cols-[minmax(0,1fr)_auto_auto] gap-x-2"
          : "grid-cols-[auto_auto_auto] justify-start gap-x-4",
      )}
    >
      {KINDS.map((kind) => {
        const { additions, deletions } = breakdown[kind];

        if (additions === 0 && deletions === 0) return null;

        const row = (
          <BreakdownRow
            key={kind}
            label={m(KIND_LABELS[kind])}
            swatch={swatches ? CHANGE_KIND_SWATCH_CLASS[kind] : undefined}
            additions={additions}
            deletions={deletions}
          />
        );

        return kind === "code" && comments ? (
          <Fragment key={kind}>
            {row}
            <BreakdownRow
              label={gt("Comments (approx.)", {
                $context: "comment lines among changed code, an estimate",
              })}
              swatch={swatches ? "invisible" : undefined}
              muted
              additions={comments.additions}
              deletions={comments.deletions}
            />
          </Fragment>
        ) : (
          row
        );
      })}
      {total ? (
        <>
          <div className="col-span-3 border-t border-border" />
          <BreakdownRow
            label={gt("Total", { $context: "sum of changed lines" })}
            additions={total.additions}
            deletions={total.deletions}
          />
        </>
      ) : null}
    </div>
  );
}

function BreakdownRow({
  label,
  swatch,
  muted = false,
  additions,
  deletions,
}: DiffTotals & { label: string; swatch?: string | undefined; muted?: boolean }) {
  return (
    <>
      <span
        className={cn(
          "flex min-w-0 items-center gap-1.5 font-sans",
          muted && "ps-3 text-muted-foreground",
        )}
      >
        {swatch ? (
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", swatch)} />
        ) : null}
        {label}
      </span>
      <span className="text-right text-diff-addition-foreground">
        +{formatDiffCount(additions)}
      </span>
      <span className="text-right text-diff-deletion">-{formatDiffCount(deletions)}</span>
    </>
  );
}
