import type { AddonLogLine } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../../ui/dialog";
import { Spinner } from "../../ui/spinner";
import { sortedLogLines } from "./addons.logic";

/** An add-on's source, read-only. */
export function AddonSourceView({
  name,
  source,
  onClose,
}: {
  readonly name: string;
  readonly source: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Source of ${{ name }}`}</DialogTitle>
        <DialogDescription>
          <T>The file as it is on this server.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <pre
          tabIndex={0}
          aria-label={gt`Add-on source`}
          className="max-h-[55vh] overflow-auto rounded-lg border border-border/60 bg-muted/30 p-3 font-mono text-xs whitespace-pre"
        >
          {source}
        </pre>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={() => copyToClipboard(source, undefined)}>
          {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          {isCopied ? <T>Copied</T> : <T>Copy</T>}
        </Button>
        <Button variant="outline" onClick={onClose}>
          <T>Close</T>
        </Button>
      </DialogFooter>
    </>
  );
}

const LEVEL_CLASS: Readonly<Record<AddonLogLine["level"], string>> = {
  info: "text-muted-foreground",
  warn: "text-warning-foreground",
  error: "text-destructive-foreground",
};

/** An add-on's recent log lines, newest last. */
export function AddonLogsView({
  name,
  lines,
  onRefresh,
  onClose,
}: {
  readonly name: string;
  readonly lines: ReadonlyArray<AddonLogLine>;
  readonly onRefresh: () => Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [refreshing, setRefreshing] = useState(false);

  const refresh = async () => {
    setRefreshing(true);
    await onRefresh();
    setRefreshing(false);
  };

  const sorted = sortedLogLines(lines);

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Logs of ${{ name }}`}</DialogTitle>
        <DialogDescription>
          <T>The most recent lines, newest last.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {sorted.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>Nothing logged yet.</T>
          </p>
        ) : (
          <ol
            tabIndex={0}
            aria-label={gt`Add-on logs`}
            className="max-h-[55vh] overflow-auto rounded-lg border border-border/60 bg-muted/30 p-3 font-mono text-xs"
          >
            {sorted.map((line) => (
              <li
                key={line.key}
                data-level={line.level}
                className={cn("flex gap-2 py-0.5", LEVEL_CLASS[line.level])}
              >
                <time dateTime={line.at} className="shrink-0 tabular-nums opacity-70">
                  {new Date(line.at).toLocaleTimeString()}
                </time>
                <span className="shrink-0 opacity-70">{line.source}</span>
                <span className="min-w-0 whitespace-pre-wrap break-words">{line.message}</span>
              </li>
            ))}
          </ol>
        )}
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button
          variant="outline"
          disabled={refreshing}
          aria-busy={refreshing}
          onClick={() => void refresh()}
        >
          {refreshing ? <Spinner size="sm" /> : <RefreshCwIcon aria-hidden />}
          <T>Refresh</T>
        </Button>
        <Button variant="outline" onClick={onClose}>
          <T>Close</T>
        </Button>
      </DialogFooter>
    </>
  );
}
