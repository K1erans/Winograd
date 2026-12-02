import {
  DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
  type DesktopLocalMirrorCacheEntry,
  type DesktopLocalMirrorCacheStats,
  type DesktopLocalMirrorDiagnosticsSnapshot,
  type DesktopLocalMirrorWorkspaceStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import { fileDisplayName } from "@t3tools/shared/path";
import { msg, Plural, T, useGT, Var } from "gt-react";
import {
  CopyIcon,
  DownloadIcon,
  FolderOpenIcon,
  PinIcon,
  PinOffIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { useLocalMirrorSnapshot } from "../../state/localMirrorStatus";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  collectSkippedLargeFiles,
  computeCacheUsagePercent,
  formatDiagnosticsMs,
  formatLocalMirrorDiagnosticsReport,
  isCacheCapClamped,
  LOCAL_MIRROR_CACHE_CAP_PRESETS,
} from "./LocalMirrorsSettings.logic";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function MirrorLiveStateBadge({
  entry,
  liveMirror,
}: {
  readonly entry: DesktopLocalMirrorCacheEntry;
  readonly liveMirror: DesktopLocalMirrorWorkspaceStatus | null;
}) {
  const gt = useGT();

  if (liveMirror === null) {
    return (
      <Badge size="sm" variant="outline">
        {gt("Cached")}
      </Badge>
    );
  }

  if (liveMirror.state === "halted" || (liveMirror.circuitBreaker ?? null) !== null) {
    return (
      <Badge size="sm" variant="error">
        {gt("Halted")}
      </Badge>
    );
  }

  if (liveMirror.conflicts.length > 0 || liveMirror.state === "conflict") {
    return (
      <Badge size="sm" variant="warning">
        {gt("{count, plural, one {{count} conflict} other {{count} conflicts}}", {
          count: Math.max(1, liveMirror.conflicts.length),
        })}
      </Badge>
    );
  }

  if (liveMirror.state === "paused") {
    return (
      <Badge size="sm" variant="secondary">
        {gt("Paused")}
      </Badge>
    );
  }

  if (liveMirror.state === "disconnected") {
    return (
      <Badge size="sm" variant="warning">
        {gt("Disconnected")}
      </Badge>
    );
  }

  if (liveMirror.state === "syncing") {
    return (
      <Badge size="sm" variant="info">
        {gt("Syncing")}
      </Badge>
    );
  }

  if (liveMirror.readOnly === true) {
    return (
      <Badge size="sm" variant="secondary">
        {gt("Read-only")}
      </Badge>
    );
  }

  if (entry.dirty) {
    return (
      <Badge size="sm" variant="warning">
        {gt("Pending sync")}
      </Badge>
    );
  }

  return (
    <Badge size="sm" variant="success">
      {gt("Synced")}
    </Badge>
  );
}

function DiagnosticsStatTile({
  label,
  value,
  tone = "default",
}: {
  readonly label: string;
  readonly value: string;
  readonly tone?: "default" | "warning";
}) {
  return (
    <div className="min-w-0 border-border/60 px-4 py-3 sm:px-5">
      <div className="truncate text-2xs font-medium uppercase tracking-widest text-muted-foreground/70">
        {label}
      </div>
      <div
        className={cn(
          "mt-1 truncate font-mono text-base font-semibold tabular-nums text-foreground",
          tone === "warning" && "text-warning-foreground",
        )}
      >
        {value}
      </div>
    </div>
  );
}

export function LocalMirrorsSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environments } = useEnvironments();
  const liveSnapshot = useLocalMirrorSnapshot();

  const settings = useClientSettings((current) => ({
    localMirrorMaxCacheBytes: current.localMirrorMaxCacheBytes,
    localMirrorAutoEvict: current.localMirrorAutoEvict,
    localMirrorSweepSingleFilesOnQuit: current.localMirrorSweepSingleFilesOnQuit,
    localMirrorPrewarmEnabled: current.localMirrorPrewarmEnabled,
    preferSshOpen: current.preferSshOpen,
  }));

  const mirrorBridge =
    typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;

  const [cacheStats, setCacheStats] = useState<DesktopLocalMirrorCacheStats | null>(null);

  const [diagnostics, setDiagnostics] = useState<DesktopLocalMirrorDiagnosticsSnapshot | null>(
    null,
  );

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [clearingCache, setClearingCache] = useState(false);

  const { copyToClipboard: copyDiagnostics, isCopied: diagnosticsCopied } = useCopyToClipboard({
    target: {
      target: "Local Mirror diagnostics",
      unavailableMessage: msg("Clipboard API is unavailable while copying diagnostics."),
      failureMessage: msg("Failed to copy diagnostics to the clipboard."),
    },
    timeout: 1_500,
  });

  const refreshFromBridge = async () => {
    if (!mirrorBridge) return;

    const [statsResult, diagnosticsResult] = await Promise.all([
      mirrorBridge.getCacheStats
        ? mirrorBridge.getCacheStats().catch(() => null)
        : Promise.resolve(null),
      mirrorBridge.getDiagnostics
        ? mirrorBridge.getDiagnostics().catch(() => null)
        : Promise.resolve(null),
    ]);

    if (statsResult !== null) setCacheStats(statsResult);

    if (diagnosticsResult !== null) setDiagnostics(diagnosticsResult);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial cache statistics and in-memory diagnostics from Electron desktopBridge
  useEffect(() => {
    if (!mirrorBridge) return;

    let cancelled = false;

    const loadAll = async () => {
      const [statsResult, diagnosticsResult] = await Promise.all([
        mirrorBridge.getCacheStats
          ? mirrorBridge.getCacheStats().catch(() => null)
          : Promise.resolve(null),
        mirrorBridge.getDiagnostics
          ? mirrorBridge.getDiagnostics().catch(() => null)
          : Promise.resolve(null),
      ]);

      if (cancelled) return;

      if (statsResult !== null) setCacheStats(statsResult);

      if (diagnosticsResult !== null) setDiagnostics(diagnosticsResult);
    };

    void loadAll();

    return () => {
      cancelled = true;
    };
  }, [mirrorBridge]);

  if (!mirrorBridge) {
    return (
      <SettingsPageContainer>
        <SettingsSection {...setting("local-mirrors-cache")}>
          <SettingsRow
            title={gt("Available in Winograd Desktop")}
            description={gt(
              "Local Mirrors sync remote workspaces directly to your SSD without SSH. Open Winograd Desktop to configure mirror cache settings and diagnostics.",
            )}
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  const refreshAll = () => {
    void refreshFromBridge();
  };

  const labelOfEnvironment = (environmentId: EnvironmentId, fallbackLabel?: string): string =>
    environments.find((env) => env.environmentId === environmentId)?.label ??
    fallbackLabel ??
    environmentId;

  const findLiveMirror = (
    environmentId: EnvironmentId,
    workspaceRoot: string,
  ): DesktopLocalMirrorWorkspaceStatus | null =>
    liveSnapshot.mirrors.find(
      (candidate) =>
        candidate.environmentId === environmentId && candidate.workspaceRoot === workspaceRoot,
    ) ?? null;

  const handleTogglePin = async (entry: DesktopLocalMirrorCacheEntry) => {
    setBusyKey(entry.key);
    await mirrorBridge.pinMirror?.({
      environmentId: entry.environmentId,
      workspaceRoot: entry.workspaceRoot,
      pinned: !entry.pinned,
    });
    setBusyKey(null);
    refreshAll();
  };

  const handleRemoveEntry = async (entry: DesktopLocalMirrorCacheEntry) => {
    setBusyKey(entry.key);

    if (entry.kind === "mirror" && mirrorBridge.removeMirror) {
      const result = await mirrorBridge.removeMirror({
        environmentId: entry.environmentId,
        workspaceRoot: entry.workspaceRoot,
        force: true,
      });

      if (result.removed) {
        toastManager.add({
          type: "success",
          title: gt("Removed Local Mirror"),
          description: gt("Reclaimed {size}.", { size: formatBytes(result.reclaimedBytes) }),
        });
      }
    } else if (entry.kind === "single-file" && entry.relativePath) {
      await mirrorBridge.closeFile({
        environmentId: entry.environmentId,
        workspaceRoot: entry.workspaceRoot,
        relativePath: entry.relativePath,
      });
    }

    setBusyKey(null);
    refreshAll();
  };

  const handleRevealPath = async (localPath: string) => {
    await window.desktopBridge?.localLauncher?.openPath({
      path: localPath,
      editor: "file-manager",
      reveal: true,
    });
  };

  const handleClearCache = async () => {
    if (!mirrorBridge.clearCache) return;
    setClearingCache(true);
    const result = await mirrorBridge.clearCache({ includePinned: false });
    setClearingCache(false);
    refreshAll();
    toastManager.add({
      type: "success",
      title: gt("Cleared Local Mirror cache"),
      description: gt(
        "{count, plural, one {Removed {count} entry ({size} reclaimed).} other {Removed {count} entries ({size} reclaimed).}}",
        {
          count: result.removedCount + result.recycledCount,
          size: formatBytes(result.reclaimedBytes),
        },
      ),
    });
  };

  const handleDownloadLargeFile = async (
    environmentId: EnvironmentId,
    workspaceRoot: string,
    relativePath: string,
  ) => {
    const key = `large:${environmentId}:${workspaceRoot}:${relativePath}`;
    setBusyKey(key);

    const result = mirrorBridge.downloadSkippedFile
      ? await mirrorBridge.downloadSkippedFile({
          environmentId,
          workspaceRoot,
          relativePath,
        })
      : await mirrorBridge.materializeFile({
          environmentId,
          workspaceRoot,
          relativePath,
        });

    setBusyKey(null);

    if (result.ok) {
      toastManager.add({
        type: "success",
        title: gt("Downloaded {file}", { file: relativePath }),
      });
      refreshAll();
    } else {
      toastManager.add({
        type: "error",
        title: gt("Could not download {file}", { file: relativePath }),
        description: result.message,
      });
    }
  };

  const handleCopyDiagnostics = () => {
    if (!diagnostics) return;
    copyDiagnostics(formatLocalMirrorDiagnosticsReport(diagnostics));
  };

  const effectiveCapBytes = cacheStats?.effectiveCapBytes ?? settings.localMirrorMaxCacheBytes;
  const totalBytes = cacheStats?.totalBytes ?? 0;
  const usagePercent = computeCacheUsagePercent(totalBytes, effectiveCapBytes);
  const capClamped = cacheStats !== null && isCacheCapClamped(cacheStats);

  const selectedCapPreset =
    LOCAL_MIRROR_CACHE_CAP_PRESETS.find(
      (preset) => preset.bytes === settings.localMirrorMaxCacheBytes,
    ) ??
    LOCAL_MIRROR_CACHE_CAP_PRESETS.find(
      (preset) => preset.bytes === DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
    ) ??
    LOCAL_MIRROR_CACHE_CAP_PRESETS[2]!;

  const skippedLarge = collectSkippedLargeFiles(liveSnapshot.mirrors);
  const mirrorEntries = (cacheStats?.entries ?? []).filter((entry) => entry.kind === "mirror");

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("local-mirrors-cache")}
        headerAction={
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={clearingCache || !mirrorBridge.clearCache}
            onClick={() => {
              void handleClearCache();
            }}
          >
            <Trash2Icon className="size-3.5" />
            <T>Clear Cache</T>
          </Button>
        }
      >
        <SettingsRow
          title={gt("Local disk usage")}
          description={
            capClamped && cacheStats.freeDiskBytes !== null ? (
              <T>
                Using <Var>{formatBytes(totalBytes)}</Var> of{" "}
                <Var>{formatBytes(effectiveCapBytes)}</Var> effective cap (auto-clamped to 10% of{" "}
                <Var>{formatBytes(cacheStats.freeDiskBytes)}</Var> free disk).
              </T>
            ) : (
              <T>
                Using <Var>{formatBytes(totalBytes)}</Var> of{" "}
                <Var>{formatBytes(effectiveCapBytes)}</Var> cache cap.
              </T>
            )
          }
          status={
            cacheStats !== null ? (
              <T>
                <Plural
                  n={cacheStats.mirrorCount}
                  one={
                    <>
                      <Var>{cacheStats.mirrorCount}</Var> mirror
                    </>
                  }
                  other={
                    <>
                      <Var>{cacheStats.mirrorCount}</Var> mirrors
                    </>
                  }
                />{" "}
                ·{" "}
                <Plural
                  n={cacheStats.singleFileCount}
                  one={
                    <>
                      <Var>{cacheStats.singleFileCount}</Var> single file
                    </>
                  }
                  other={
                    <>
                      <Var>{cacheStats.singleFileCount}</Var> single files
                    </>
                  }
                />{" "}
                · <Var>{cacheStats.pinnedCount}</Var> pinned
              </T>
            ) : undefined
          }
        >
          <div className="mt-2 pb-2">
            <div
              role="progressbar"
              aria-label={gt("Local Mirror cache usage")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={usagePercent}
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            >
              <div
                className={cn(
                  "h-full rounded-full transition-all",
                  usagePercent >= 90 ? "bg-warning" : "bg-primary",
                )}
                style={{ width: `${usagePercent}%` }}
              />
            </div>
          </div>
        </SettingsRow>

        <SettingsRow
          title={gt("Cache size cap")}
          description={gt(
            "Maximum local SSD space for synced mirrors. Always auto-clamped to at most 10% of free disk space.",
          )}
          devicePreference
          control={
            <Select
              value={String(selectedCapPreset.bytes)}
              onValueChange={(next) => {
                const parsed = Number(next);

                if (Number.isFinite(parsed) && parsed > 0) {
                  updateClientSettings({ localMirrorMaxCacheBytes: parsed });
                  refreshAll();
                }
              }}
            >
              <SelectTrigger aria-label={gt("Cache size cap")} size="sm">
                <SelectValue>{gt("{gb} GB", { gb: selectedCapPreset.gb })}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {LOCAL_MIRROR_CACHE_CAP_PRESETS.map((preset) => (
                  <SelectItem key={preset.bytes} value={String(preset.bytes)}>
                    {gt("{gb} GB", { gb: preset.gb })}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection {...setting("local-mirrors-retention")}>
        <SettingsRow
          title={gt("Automatic eviction")}
          description={gt(
            "Automatically evict idle, unpinned mirrors using frequency and recency TTLs to stay under the cache cap.",
          )}
          devicePreference
          control={
            <Switch
              aria-label={gt("Automatic eviction")}
              checked={settings.localMirrorAutoEvict}
              onCheckedChange={(checked) => {
                updateClientSettings({ localMirrorAutoEvict: checked });
              }}
            />
          }
        />

        <SettingsRow
          title={gt("Sweep single files on quit")}
          description={gt("Clean up clean On-Demand Local Files when quitting Winograd Desktop.")}
          devicePreference
          control={
            <Switch
              aria-label={gt("Sweep single files on quit")}
              checked={settings.localMirrorSweepSingleFilesOnQuit}
              onCheckedChange={(checked) => {
                updateClientSettings({ localMirrorSweepSingleFilesOnQuit: checked });
              }}
            />
          }
        />

        <SettingsRow
          title={gt("Predictive pre-warming")}
          description={gt(
            "Silently pre-warm Wave 0+1 caches and worktree deltas in the background. Turn off on metered networks.",
          )}
          devicePreference
          control={
            <Switch
              aria-label={gt("Predictive pre-warming")}
              checked={settings.localMirrorPrewarmEnabled}
              onCheckedChange={(checked) => {
                updateClientSettings({ localMirrorPrewarmEnabled: checked });
              }}
            />
          }
        />

        <SettingsRow
          title={gt("Prefer Open over SSH")}
          description={gt(
            "Use Open over SSH as the default action when an SSH route exists instead of Open Locally.",
          )}
          devicePreference
          control={
            <Switch
              aria-label={gt("Prefer Open over SSH")}
              checked={settings.preferSshOpen}
              onCheckedChange={(checked) => {
                updateClientSettings({ preferSshOpen: checked });
              }}
            />
          }
        />
      </SettingsSection>

      <SettingsSection {...setting("local-mirrors-list")}>
        {mirrorEntries.length === 0 ? (
          <SettingsRow
            title={gt("No cached mirrors")}
            description={gt(
              "Open a remote workspace locally from any thread header to create a Local Mirror.",
            )}
          />
        ) : (
          mirrorEntries.map((entry) => {
            const name = fileDisplayName(entry.workspaceRoot);
            const envLabel = labelOfEnvironment(entry.environmentId, entry.environmentLabel);
            const liveMirror = findLiveMirror(entry.environmentId, entry.workspaceRoot);
            const isBusy = busyKey === entry.key;

            return (
              <SettingsRow
                key={entry.key}
                title={
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span>{name}</span>
                    <MirrorLiveStateBadge entry={entry} liveMirror={liveMirror} />
                    {entry.pinned ? (
                      <Badge size="sm" variant="info">
                        {gt("Pinned")}
                      </Badge>
                    ) : null}
                  </span>
                }
                description={
                  <span className="font-mono text-2xs">
                    {envLabel} · {entry.workspaceRoot}
                  </span>
                }
                status={
                  <T>
                    <Var>{formatBytes(entry.sizeBytes)}</Var> ·{" "}
                    <Plural
                      n={entry.openCount}
                      one={
                        <>
                          <Var>{entry.openCount}</Var> open
                        </>
                      }
                      other={
                        <>
                          <Var>{entry.openCount}</Var> opens
                        </>
                      }
                    />
                  </T>
                }
                control={
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt("Reveal {name}", { name })}
                      disabled={isBusy}
                      onClick={() => {
                        void handleRevealPath(entry.localPath);
                      }}
                    >
                      <FolderOpenIcon className="size-3.5" />
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      aria-label={
                        entry.pinned ? gt("Unpin {name}", { name }) : gt("Pin {name}", { name })
                      }
                      disabled={isBusy || !mirrorBridge.pinMirror}
                      onClick={() => {
                        void handleTogglePin(entry);
                      }}
                    >
                      {entry.pinned ? (
                        <>
                          <PinOffIcon className="size-3.5" />
                          <T>Unpin</T>
                        </>
                      ) : (
                        <>
                          <PinIcon className="size-3.5" />
                          <T>Pin</T>
                        </>
                      )}
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      aria-label={gt("Remove {name}", { name })}
                      disabled={isBusy}
                      onClick={() => {
                        void handleRemoveEntry(entry);
                      }}
                    >
                      <Trash2Icon className="size-3.5" />
                      <T>Remove</T>
                    </Button>
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      <SettingsSection {...setting("local-mirrors-skipped")}>
        {skippedLarge.totalCount === 0 ? (
          <SettingsRow
            title={gt("No skipped large files")}
            description={gt(
              "Files larger than 10 MB are skipped during bulk mirror sync and listed here for on-demand download.",
            )}
          />
        ) : skippedLarge.rows.length === 0 ? (
          <SettingsRow
            title={gt(
              "{count, plural, one {{count} large file skipped (> 10 MB)} other {{count} large files skipped (> 10 MB)}}",
              { count: skippedLarge.totalCount },
            )}
            description={gt(
              "Open any skipped file directly from the file browser to download it on demand (up to 100 MB).",
            )}
          />
        ) : (
          skippedLarge.rows.map((file) => {
            const rowKey = `large:${file.environmentId}:${file.workspaceRoot}:${file.relativePath}`;

            return (
              <SettingsRow
                key={rowKey}
                title={<code className="font-mono text-xs">{file.relativePath}</code>}
                description={`${labelOfEnvironment(file.environmentId)} · ${fileDisplayName(file.workspaceRoot)}`}
                status={formatBytes(file.sizeBytes)}
                control={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyKey === rowKey}
                    onClick={() => {
                      void handleDownloadLargeFile(
                        file.environmentId,
                        file.workspaceRoot,
                        file.relativePath,
                      );
                    }}
                  >
                    <DownloadIcon className="size-3.5" />
                    <T>Download</T>
                  </Button>
                }
              />
            );
          })
        )}
      </SettingsSection>

      <SettingsSection
        {...setting("local-mirrors-diagnostics")}
        headerAction={
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt("Refresh diagnostics")}
              onClick={refreshAll}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={diagnostics === null}
              onClick={handleCopyDiagnostics}
            >
              <CopyIcon className="size-3.5" />
              {diagnosticsCopied ? <T>Copied Diagnostics</T> : <T>Copy Diagnostics</T>}
            </Button>
          </div>
        }
      >
        <div className="px-4 py-2.5 text-xs text-muted-foreground sm:px-5">
          <T>
            In-memory ring buffer of sync timings, Waves 0–3, RTT, absorbed echoes, watcher
            overflows, skipped files, and conflicts. File paths, filenames, and file contents are
            strictly excluded.
          </T>
        </div>

        <div className="grid grid-cols-2 border-t border-border/60 sm:grid-cols-4">
          <DiagnosticsStatTile
            label={gt("Wave 0 / Wave 1")}
            value={`${formatDiagnosticsMs(diagnostics?.lastWaveTimings?.wave0Ms)} / ${formatDiagnosticsMs(diagnostics?.lastWaveTimings?.wave1Ms)}`}
          />
          <DiagnosticsStatTile
            label={gt("Wave 2 / Wave 3")}
            value={`${formatDiagnosticsMs(diagnostics?.lastWaveTimings?.wave2Ms)} / ${formatDiagnosticsMs(diagnostics?.lastWaveTimings?.wave3Ms)}`}
          />
          <DiagnosticsStatTile
            label={gt("RTT (Last / Avg)")}
            value={`${formatDiagnosticsMs(diagnostics?.lastRttMs)} / ${formatDiagnosticsMs(diagnostics?.avgRttMs)}`}
          />
          <DiagnosticsStatTile
            label={gt("Echoes absorbed")}
            value={String(diagnostics?.echoesAbsorbed ?? 0)}
          />
          <DiagnosticsStatTile
            label={gt("Watcher overflows")}
            value={String(diagnostics?.watcherOverflows ?? 0)}
            tone={(diagnostics?.watcherOverflows ?? 0) > 0 ? "warning" : "default"}
          />
          <DiagnosticsStatTile
            label={gt("Skipped > 10 MB")}
            value={String(diagnostics?.totalSkippedLargeFiles ?? skippedLarge.totalCount)}
          />
          <DiagnosticsStatTile
            label={gt("Active conflicts")}
            value={String(diagnostics?.activeConflictCount ?? 0)}
            tone={(diagnostics?.activeConflictCount ?? 0) > 0 ? "warning" : "default"}
          />
          <DiagnosticsStatTile
            label={gt("Ring buffer")}
            value={diagnostics ? `${diagnostics.entries.length}/${diagnostics.capacity}` : "0/200"}
          />
        </div>

        {diagnostics && diagnostics.entries.length > 0 ? (
          <div className="border-t border-border/60">
            <ScrollArea
              radius="none"
              chainVerticalScroll
              scrollFade
              hideScrollbars
              className="w-full max-w-full"
            >
              <table className="w-full min-w-[540px] text-left text-xs">
                <thead className="border-b border-border/60 text-2xs uppercase tracking-widest text-muted-foreground/70">
                  <tr>
                    <th className="px-4 py-2 font-semibold">#</th>
                    <th className="px-4 py-2 font-semibold">
                      <T>Event</T>
                    </th>
                    <th className="px-4 py-2 font-semibold">
                      <T>Wave</T>
                    </th>
                    <th className="px-4 py-2 font-semibold">
                      <T>Duration</T>
                    </th>
                    <th className="px-4 py-2 font-semibold">
                      <T>Files</T>
                    </th>
                    <th className="px-4 py-2 font-semibold">
                      <T>Reason</T>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60 font-mono text-2xs">
                  {diagnostics.entries
                    .slice(-20)
                    .toReversed()
                    .map((entry) => (
                      <tr key={entry.id}>
                        <td className="px-4 py-2 text-muted-foreground">{entry.id}</td>
                        <td className="px-4 py-2 text-foreground">{entry.kind}</td>
                        <td className="px-4 py-2 text-muted-foreground">
                          {entry.wave !== undefined ? `W${entry.wave}` : "-"}
                        </td>
                        <td className="px-4 py-2 tabular-nums">
                          {formatDiagnosticsMs(entry.durationMs)}
                        </td>
                        <td className="px-4 py-2 tabular-nums text-muted-foreground">
                          {entry.fileCount ?? "-"}
                        </td>
                        <td className="px-4 py-2 text-muted-foreground">{entry.reason ?? "-"}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </ScrollArea>
          </div>
        ) : (
          <div className="border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
            <T>No Local Mirror sync events recorded in this session yet.</T>
          </div>
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
