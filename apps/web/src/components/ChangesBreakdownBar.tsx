import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestChangeBreakdown } from "@t3tools/contracts/pullRequest";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { changeBreakdownSegments } from "./GitActionsControl.logic";
import { CHANGE_KIND_SWATCH_CLASS, ChangeBreakdownGrid } from "./pullRequest/ChangeBreakdownGrid";

/**
 * A static bar of the Changes row's lines by kind. Expanding it shows the split, with comment
 * lines in code, which the server counts only once someone expands it.
 */
export function ChangesBreakdownBar({
  breakdown,
  total,
  environmentId,
  cwd,
  baseRef,
  ignoreWhitespace,
  workspaceRevision,
  diffHash,
}: {
  breakdown: NonNullable<PullRequestChangeBreakdown>;
  total: { additions: number; deletions: number };
  environmentId: EnvironmentId;
  cwd: string;
  baseRef: string | null;
  ignoreWhitespace: boolean;
  workspaceRevision: string | null;
  /** The branch comparison the breakdown came from; a new one recounts comments. */
  diffHash: string | null;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);

  const lineBreakdown = useEnvironmentQuery(
    expanded && diffHash !== null
      ? revisionedQuery(
          reviewEnvironment.diffLineBreakdown({
            environmentId,
            input: baseRef ? { cwd, baseRef, ignoreWhitespace } : { cwd, ignoreWhitespace },
          }),
          workspaceRevision,
          { detail: diffHash },
        )
      : null,
  );

  const segments = changeBreakdownSegments(breakdown);

  if (segments.length === 0) return null;
  const comments = lineBreakdown.data?.comments;

  return (
    <div className="ps-9 pe-2.5">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? gt`Hide line breakdown` : gt`Show line breakdown`}
        className="flex w-full cursor-pointer items-center rounded-sm py-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="flex h-1 w-full gap-px overflow-hidden rounded-full">
          {segments.map((segment) => (
            <span
              key={segment.kind}
              data-kind={segment.kind}
              className={cn("h-full min-w-0.5", CHANGE_KIND_SWATCH_CLASS[segment.kind])}
              style={{ width: `${segment.percent}%` }}
            />
          ))}
        </span>
      </button>
      {expanded ? (
        <div className="space-y-1 pt-1 pb-2 text-xs">
          <ChangeBreakdownGrid
            breakdown={breakdown}
            total={total}
            swatches
            fill
            {...(comments ? { comments } : {})}
          />
          {lineBreakdown.isPending && !comments ? (
            <p className="text-muted-foreground">
              <T>Counting comment lines…</T>
            </p>
          ) : null}
          {lineBreakdown.data?.partial ? (
            <p className="text-muted-foreground">
              <T>Some files were too large to read, so comments may be undercounted.</T>
            </p>
          ) : null}
          {lineBreakdown.error && !comments ? (
            <p className="text-muted-foreground">
              <T>Could not count comment lines.</T>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
