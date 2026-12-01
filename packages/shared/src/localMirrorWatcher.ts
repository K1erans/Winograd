// @effect-diagnostics nodeBuiltinImport:off -- Pure-TS fs.watch fallback behind the WorkspaceWatcher seam.
import * as NodeFS from "node:fs";
import * as Predicate from "effect/Predicate";

export type WorkspaceWatchEvent =
  | {
      readonly kind: "change";
      readonly fileName: string;
    }
  | {
      readonly kind: "overflow";
      readonly reason: "watcher_overflow" | "watcher_error";
      readonly message?: string;
    };

export interface WorkspaceWatchHandle {
  readonly close: () => Promise<void> | void;
}

/**
 * Seam for directory watching shared by server `WorkspaceWatchService` and Desktop sync engine.
 * Ships with a pure-TS `fs.watch` implementation; #28 swaps in the native Rust watcher behind
 * this exact interface.
 */
export interface WorkspaceWatcher {
  readonly watchDirectory: (
    directoryPath: string,
    onEvent: (event: WorkspaceWatchEvent) => void,
  ) => WorkspaceWatchHandle;
}

function readErrnoCode(error: Error): string | undefined {
  return "code" in error && Predicate.isString(error.code) ? error.code : undefined;
}

export function createFsWorkspaceWatcher(): WorkspaceWatcher {
  return {
    watchDirectory(directoryPath, onEvent) {
      let closed = false;
      let watcher: NodeFS.FSWatcher | null = null;

      try {
        watcher = NodeFS.watch(directoryPath, { persistent: false }, (_eventType, rawName) => {
          if (closed) return;

          if (rawName === null || rawName === undefined) {
            onEvent({
              kind: "overflow",
              reason: "watcher_overflow",
              message: "OS watcher omitted filename",
            });

            return;
          }

          const fileName = Predicate.isString(rawName)
            ? rawName
            : Buffer.from(rawName).toString("utf8");

          onEvent({ kind: "change", fileName });
        });

        watcher.on("error", (error) => {
          if (closed) return;

          const code = readErrnoCode(error);

          onEvent({
            kind: "overflow",
            reason: code === "ENOSPC" || code === "EMFILE" ? "watcher_overflow" : "watcher_error",
            message: error.message,
          });
        });
      } catch (error) {
        queueMicrotask(() => {
          if (closed) return;

          onEvent({
            kind: "overflow",
            reason: "watcher_error",
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }

      return {
        close() {
          if (closed) return;
          closed = true;
          watcher?.close();
          watcher = null;
        },
      };
    },
  };
}
