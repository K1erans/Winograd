import {
  CUSTOM_OPEN_PROFILE_ARG_MAX_LENGTH,
  CUSTOM_OPEN_PROFILE_COMMAND_MAX_LENGTH,
  CUSTOM_OPEN_PROFILE_MAX_ARGS,
  CUSTOM_OPEN_PROFILE_MAX_COUNT,
  CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH,
  CustomOpenProfile,
  dedupeCustomOpenProfiles,
  DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES,
  type CustomOpenProfileId,
  type DesktopLocalMirrorCacheStats,
  type DesktopLocalMirrorDiagnosticsSnapshot,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  normalizeLocalMirrorFilterOverrides,
  normalizeLocalMirrorGlob,
} from "@t3tools/shared/localMirrorFilter";
import { fileDisplayName } from "@t3tools/shared/path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CopyIcon,
  DownloadIcon,
  FolderOpenIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RefreshCwIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useState } from "react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import {
  persistClientSettingsUpdate,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { formatBytes } from "../../lib/formatBytes";
import { cn, randomUUID } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import {
  downloadSkippedLocalMirrorFile,
  findLocalMirror,
  removeLocalMirror,
  useLocalMirrorSnapshot,
} from "../../state/localMirrorStatus";
import { describeMirrorBadge } from "../localMirror/LocalMirrorConflictPanel";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const GIB = 1024 ** 3;
const CAP_GBS = [1, 2, 5, 10, 20, 50] as const;

const fmtMs = (v: number | null | undefined) =>
  v == null || !Number.isFinite(v)
    ? "-"
    : v >= 1e3
      ? `${(v / 1e3).toFixed(2)} s`
      : `${Math.round(v)} ms`;

export function LocalMirrorsSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environments } = useEnvironments();
  const live = useLocalMirrorSnapshot();
  const s = useClientSettings();
  const bridge = typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;
  const [stats, setStats] = useState<DesktopLocalMirrorCacheStats | null>(null);
  const [diag, setDiag] = useState<DesktopLocalMirrorDiagnosticsSnapshot | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads cache stats & diagnostics from Electron desktopBridge
  useEffect(() => {
    if (!bridge || tick < 0) return;
    let dead = false;
    void Promise.all([
      bridge.getCacheStats?.().catch(() => null),
      bridge.getDiagnostics?.().catch(() => null),
    ]).then(([cs, dg]) => {
      if (dead) return;

      if (cs) setStats(cs);

      if (dg) setDiag(dg);
    });

    return () => {
      dead = true;
    };
  }, [bridge, tick]);

  if (!bridge)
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

  const refresh = () => setTick((n) => n + 1);

  const envLabel = (id: EnvironmentId, fb?: string) =>
    environments.find((e) => e.environmentId === id)?.label ?? fb ?? id;

  const runBusy = <T,>(key: string, work: () => Promise<T>) => {
    setBusyKey(key);
    void work()
      .catch(() => undefined)
      .finally(() => {
        setBusyKey(null);
        refresh();
      });
  };

  const capBytes = stats?.effectiveCapBytes ?? s.localMirrorMaxCacheBytes;
  const totalBytes = stats?.totalBytes ?? 0;
  const pct = capBytes > 0 ? Math.min(100, Math.round((totalBytes / capBytes) * 100)) : 0;

  const capGb =
    CAP_GBS.find((g) => g * GIB === s.localMirrorMaxCacheBytes) ??
    DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES / GIB;

  const skippedRows = live.mirrors.flatMap((m) =>
    (m.skippedLargeFileEntries ?? []).map((e) => ({
      environmentId: m.environmentId,
      workspaceRoot: m.workspaceRoot,
      ...e,
    })),
  );

  const mirrors = (stats?.entries ?? []).filter((e) => e.kind === "mirror");
  const w = diag?.lastWaveTimings;

  const onClearCache = () =>
    bridge.clearCache &&
    runBusy("clear", async () => {
      const r = await bridge.clearCache!({ includePinned: false });
      toastManager.add({
        type: "success",
        title: gt("Cleared Local Mirror cache"),
        description: gt(
          "{count, plural, one {Removed {count} entry ({size} reclaimed).} other {Removed {count} entries ({size} reclaimed).}}",
          { count: r.removedCount + r.recycledCount, size: formatBytes(r.reclaimedBytes) },
        ),
      });
    });

  const onCopyDiag = () =>
    diag &&
    void writeTextToClipboard(JSON.stringify({ piiRedacted: true, ...diag }, null, 2)).then(
      () => toastManager.add({ type: "success", title: gt("Copied Diagnostics") }),
      () =>
        toastManager.add({
          type: "error",
          title: gt("Failed to copy diagnostics to the clipboard."),
        }),
    );

  const diagTiles: ReadonlyArray<readonly [string, string, boolean?]> = [
    [gt("Wave 0 / Wave 1"), `${fmtMs(w?.wave0Ms)} / ${fmtMs(w?.wave1Ms)}`],
    [gt("Wave 2 / Wave 3"), `${fmtMs(w?.wave2Ms)} / ${fmtMs(w?.wave3Ms)}`],
    [gt("RTT (Last / Avg)"), `${fmtMs(diag?.lastRttMs)} / ${fmtMs(diag?.avgRttMs)}`],
    [gt("Echoes absorbed"), String(diag?.echoesAbsorbed ?? 0)],
    [
      gt("Watcher overflows"),
      String(diag?.watcherOverflows ?? 0),
      (diag?.watcherOverflows ?? 0) > 0,
    ],
    [
      gt("Skipped > 10 MB"),
      String(
        diag?.totalSkippedLargeFiles ?? live.mirrors.reduce((n, m) => n + m.skippedLargeFiles, 0),
      ),
    ],
    [
      gt("Active conflicts"),
      String(diag?.activeConflictCount ?? 0),
      (diag?.activeConflictCount ?? 0) > 0,
    ],
    [gt("Ring buffer"), diag ? `${diag.entries.length}/${diag.capacity}` : "0/200"],
  ];

  const toggles = [
    [
      "localMirrorAutoEvict",
      gt("Automatic eviction"),
      gt(
        "Automatically evict idle, unpinned mirrors using frequency and recency TTLs to stay under the cache cap.",
      ),
      s.localMirrorAutoEvict,
    ],
    [
      "localMirrorSweepSingleFilesOnQuit",
      gt("Sweep single files on quit"),
      gt("Clean up clean On-Demand Local Files when quitting Winograd Desktop."),
      s.localMirrorSweepSingleFilesOnQuit,
    ],
    [
      "localMirrorPrewarmEnabled",
      gt("Predictive pre-warming"),
      gt(
        "Silently pre-warm Wave 0+1 caches and worktree deltas in the background. Turn off on metered networks.",
      ),
      s.localMirrorPrewarmEnabled,
    ],
    [
      "preferSshOpen",
      gt("Prefer Open over SSH"),
      gt(
        "Use Open over SSH as the default action when an SSH route exists instead of Open Locally.",
      ),
      s.preferSshOpen,
    ],
  ] as const;

  const usageDesc =
    stats?.freeDiskBytes != null && stats.effectiveCapBytes < stats.configuredCapBytes
      ? gt("Using {used} of {cap} effective cap (auto-clamped to 10% of {free} free disk).", {
          used: formatBytes(totalBytes),
          cap: formatBytes(capBytes),
          free: formatBytes(stats.freeDiskBytes),
        })
      : gt("Using {used} of {cap} cache cap.", {
          used: formatBytes(totalBytes),
          cap: formatBytes(capBytes),
        });

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting("local-mirrors-cache")}
        headerAction={
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={busyKey === "clear" || !bridge.clearCache}
            onClick={onClearCache}
          >
            <Trash2Icon className="size-3.5" />
            <T>Clear Cache</T>
          </Button>
        }
      >
        <SettingsRow
          title={gt("Local disk usage")}
          description={usageDesc}
          status={
            stats
              ? gt(
                  "{mirrors, plural, one {{mirrors} mirror} other {{mirrors} mirrors}} · {files, plural, one {{files} single file} other {{files} single files}} · {pinned} pinned",
                  {
                    mirrors: stats.mirrorCount,
                    files: stats.singleFileCount,
                    pinned: stats.pinnedCount,
                  },
                )
              : undefined
          }
        >
          <div
            role="progressbar"
            aria-label={gt("Local Mirror cache usage")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="my-2 h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              className={cn(
                "h-full rounded-full transition-all",
                pct >= 90 ? "bg-warning" : "bg-primary",
              )}
              style={{ width: `${pct}%` }}
            />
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
              value={String(capGb * GIB)}
              onValueChange={(next) => {
                const n = Number(next);

                if (Number.isFinite(n) && n > 0) {
                  updateClientSettings({ localMirrorMaxCacheBytes: n });
                  refresh();
                }
              }}
            >
              <SelectTrigger aria-label={gt("Cache size cap")} size="sm">
                <SelectValue>{gt("{gb} GB", { gb: capGb })}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {CAP_GBS.map((gb) => (
                  <SelectItem key={gb} value={String(gb * GIB)}>
                    {gt("{gb} GB", { gb })}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection {...setting("local-mirrors-retention")}>
        {toggles.map(([key, title, desc, checked]) => (
          <SettingsRow
            key={key}
            title={title}
            description={desc}
            devicePreference
            control={
              <Switch
                aria-label={title}
                checked={checked}
                onCheckedChange={(v) => updateClientSettings({ [key]: v })}
              />
            }
          />
        ))}
      </SettingsSection>

      <SettingsSection {...setting("local-mirrors-list")}>
        {mirrors.length === 0 ? (
          <SettingsRow
            title={gt("No cached mirrors")}
            description={gt(
              "Open a remote workspace locally from any thread header to create a Local Mirror.",
            )}
          />
        ) : (
          mirrors.map((e) => {
            const name = fileDisplayName(e.workspaceRoot);
            const cur = findLocalMirror(live.mirrors, e.environmentId, e.workspaceRoot);
            const [variant, statusLabel] = describeMirrorBadge(cur, gt, e.dirty);
            const busy = busyKey === e.key;
            const id = { environmentId: e.environmentId, workspaceRoot: e.workspaceRoot };

            return (
              <SettingsRow
                key={e.key}
                title={
                  <span className="flex flex-wrap items-center gap-1.5">
                    {name}
                    <Badge size="sm" variant={variant}>
                      {statusLabel}
                    </Badge>
                    {e.pinned && (
                      <Badge size="sm" variant="info">
                        {gt("Pinned")}
                      </Badge>
                    )}
                  </span>
                }
                description={
                  <span className="font-mono text-2xs">
                    {envLabel(e.environmentId, e.environmentLabel)} · {e.workspaceRoot}
                  </span>
                }
                status={gt("{size} · {opens, plural, one {{opens} open} other {{opens} opens}}", {
                  size: formatBytes(e.sizeBytes),
                  opens: e.openCount,
                })}
                control={
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={gt("Reveal {name}", { name })}
                      disabled={busy}
                      onClick={() =>
                        void window.desktopBridge?.localLauncher?.openPath({
                          path: e.localPath,
                          editor: "file-manager",
                          reveal: true,
                        })
                      }
                    >
                      <FolderOpenIcon className="size-3.5" />
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      aria-label={
                        e.pinned ? gt("Unpin {name}", { name }) : gt("Pin {name}", { name })
                      }
                      disabled={busy || !bridge.pinMirror}
                      onClick={() =>
                        runBusy(e.key, () => bridge.pinMirror!({ ...id, pinned: !e.pinned }))
                      }
                    >
                      {e.pinned ? (
                        <PinOffIcon className="size-3.5" />
                      ) : (
                        <PinIcon className="size-3.5" />
                      )}
                      {e.pinned ? <T>Unpin</T> : <T>Pin</T>}
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      aria-label={gt("Remove {name}", { name })}
                      disabled={busy}
                      onClick={() =>
                        runBusy(e.key, () =>
                          removeLocalMirror({
                            ...id,
                            pendingLocalChanges: cur?.pendingLocalChanges ?? (e.dirty ? 1 : 0),
                            conflictCount: cur?.conflicts.length ?? e.conflictCount,
                          }),
                        )
                      }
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
        {skippedRows.length === 0 ? (
          <SettingsRow
            title={gt("No skipped large files")}
            description={gt(
              "Files larger than 10 MB are skipped during bulk mirror sync and listed here for on-demand download.",
            )}
          />
        ) : (
          skippedRows.map((file) => {
            const key = `large:${file.environmentId}:${file.workspaceRoot}:${file.relativePath}`;

            return (
              <SettingsRow
                key={key}
                title={<code className="font-mono text-xs">{file.relativePath}</code>}
                description={`${envLabel(file.environmentId)} · ${fileDisplayName(file.workspaceRoot)}`}
                status={formatBytes(file.sizeBytes)}
                control={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyKey === key}
                    onClick={() => runBusy(key, () => downloadSkippedLocalMirrorFile(file))}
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
              onClick={refresh}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
            <Button size="xs" variant="outline" disabled={diag === null} onClick={onCopyDiag}>
              <CopyIcon className="size-3.5" />
              <T>Copy Diagnostics</T>
            </Button>
          </div>
        }
      >
        <p className="px-4 py-2.5 text-xs text-muted-foreground sm:px-5">
          <T>
            In-memory ring buffer of sync timings, Waves 0–3, RTT, absorbed echoes, watcher
            overflows, skipped files, and conflicts. File paths, filenames, and file contents are
            strictly excluded.
          </T>
        </p>
        <div className="grid grid-cols-2 border-t border-border/60 sm:grid-cols-4">
          {diagTiles.map(([label, value, warn]) => (
            <div key={label} className="min-w-0 border-border/60 px-4 py-3 sm:px-5">
              <div className="truncate text-2xs font-medium uppercase tracking-widest text-muted-foreground/70">
                {label}
              </div>
              <div
                className={cn(
                  "mt-1 truncate font-mono text-base font-semibold tabular-nums text-foreground",
                  warn && "text-warning-foreground",
                )}
              >
                {value}
              </div>
            </div>
          ))}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function GlobRow(p: {
  readonly searchId: "project-local-mirror-include-globs" | "project-local-mirror-exclude-globs";
  readonly title: string;
  readonly description: string;
  readonly clearLabel: string;
  readonly ariaLabel: string;
  readonly placeholder: string;
  readonly patterns: readonly string[];
  readonly disabled: boolean;
  readonly onChange: (next: readonly string[]) => void;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [draft, setDraft] = useState("");

  const add = () => {
    const cleaned = normalizeLocalMirrorGlob(draft);

    if (cleaned === null) return;

    if (!p.patterns.includes(cleaned)) p.onChange([...p.patterns, cleaned]);
    setDraft("");
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={["localMirrorFilter"]}
      {...setting(p.searchId)}
      title={p.title}
      description={p.description}
      resetAction={
        p.patterns.length > 0 ? (
          <SettingResetButton
            ariaLabel={p.clearLabel}
            disabled={p.disabled}
            onClick={() => p.onChange([])}
          />
        ) : null
      }
    >
      <div className="mt-2.5 flex flex-col gap-2 pb-1">
        <div className="flex items-center gap-2">
          <Input
            size="sm"
            value={draft}
            disabled={p.disabled}
            aria-label={p.ariaLabel}
            placeholder={p.placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={p.disabled || !draft.trim()}
            onClick={add}
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
            <T>Add</T>
          </Button>
        </div>
        {p.patterns.length > 0 && (
          <ul className="flex flex-wrap gap-1.5">
            {p.patterns.map((pat) => (
              <li
                key={pat}
                className="flex items-center gap-1 rounded-md border border-border/60 bg-muted/30 py-0.5 pl-2 pr-0.5 font-mono text-xs"
              >
                {pat}
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  disabled={p.disabled}
                  aria-label={gt("Remove {pattern}", { pattern: pat })}
                  onClick={() => p.onChange(p.patterns.filter((x) => x !== pat))}
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </SettingsRow>
  );
}

export function ProjectLocalMirrorFilterSettings() {
  const scope = useOptionalSettingsScope();

  return scope === null ? null : (
    <FilterSettingsContent disabled={scope.connectedEnvironments.length === 0} />
  );
}

function FilterSettingsContent({ disabled }: { readonly disabled: boolean }) {
  const gt = useGT();
  const f = normalizeLocalMirrorFilterOverrides(useScopedSettings((s) => s.localMirrorFilter));
  const update = useUpdateScopedSettings();

  const set = (includeGlobs: readonly string[], excludeGlobs: readonly string[]) =>
    update({
      localMirrorFilter: normalizeLocalMirrorFilterOverrides({ includeGlobs, excludeGlobs }),
    });

  return (
    <SettingsSection title={gt("Local Mirror filters")}>
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          Local Mirror syncs workspace files and dotfiles by default, skipping built-in heavy build
          or dependency folders and files over 10 MB. VCS metadata (.git) and internal server files
          are always blocked.
        </T>
      </p>
      <GlobRow
        searchId="project-local-mirror-include-globs"
        title={gt("Include globs")}
        description={gt(
          "Re-include specific paths inside default excluded folders (for example, dist/public/**).",
        )}
        clearLabel={gt("Clear include globs")}
        ariaLabel={gt("Local Mirror include globs")}
        placeholder={gt("dist/public/**")}
        patterns={f.includeGlobs}
        disabled={disabled}
        onChange={(n) => set(n, f.excludeGlobs)}
      />
      <GlobRow
        searchId="project-local-mirror-exclude-globs"
        title={gt("Exclude globs")}
        description={gt(
          "Skip additional heavy directories or file patterns during bulk Local Mirror sync (for example, datasets/** or *.parquet).",
        )}
        clearLabel={gt("Clear exclude globs")}
        ariaLabel={gt("Local Mirror exclude globs")}
        placeholder={gt("datasets/**")}
        patterns={f.excludeGlobs}
        disabled={disabled}
        onChange={(n) => set(f.includeGlobs, n)}
      />
    </SettingsSection>
  );
}

const EMPTY_DRAFT = { name: "", command: "", argsText: "" };

const PROFILE_PRESETS = [
  { name: "Emacs", command: "ghostty", args: ["-e", "emacs", "-nw", "{path}"] },
  { name: "Neovim", command: "ghostty", args: ["-e", "nvim", "{path}"] },
  { name: "Helix", command: "ghostty", args: ["-e", "hx", "{path}"] },
  { name: "Custom shell", command: "ghostty", args: ["--working-directory={dir}"] },
] as const;

const parseArgs = (text: string) => text.split(/\r?\n/u).filter(Boolean);

const fmtArgv = (cmd: string, args: readonly string[]) =>
  [cmd, ...args].map((t) => (/\s/u.test(t) ? `"${t.replaceAll('"', '\\"')}"` : t)).join(" ");

const decodeProfileOpt = Schema.decodeUnknownOption(CustomOpenProfile);

export function CustomOpenProfilesSettings() {
  const gt = useGT();
  const fid = useId();
  const profiles = dedupeCustomOpenProfiles(useClientSettings((s) => s.customOpenProfiles));
  const [editing, setEditing] = useState<"add" | CustomOpenProfileId | null>(null);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const previewArgs = parseArgs(draft.argsText);
  const trimmedCmd = draft.command.trim();

  const save = (fn: (l: ReadonlyArray<CustomOpenProfile>) => ReadonlyArray<CustomOpenProfile>) =>
    void persistClientSettingsUpdate((c) => ({
      ...c,
      customOpenProfiles: [...fn(dedupeCustomOpenProfiles(c.customOpenProfiles))],
    }));

  const move = (id: CustomOpenProfileId, delta: -1 | 1) =>
    save((l) => {
      const i = l.findIndex((p) => p.id === id);

      if (i === -1 || i + delta < 0 || i + delta >= l.length) return l;
      const next = [...l];
      next.splice(i + delta, 0, next.splice(i, 1)[0]!);

      return next;
    });

  const openForm = (next: "add" | CustomOpenProfileId | null, nextDraft = EMPTY_DRAFT) => {
    setEditing(next);
    setDraft(nextDraft);
    setError(null);
  };

  const patch = (p: Partial<typeof EMPTY_DRAFT>) => {
    setDraft({ ...draft, ...p });
    setError(null);
  };

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    const [name, command, args] = [
      draft.name.trim(),
      draft.command.trim(),
      parseArgs(draft.argsText),
    ];

    const isEdit = editing !== null && editing !== "add";

    const ok =
      name.length <= CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH &&
      command.length <= CUSTOM_OPEN_PROFILE_COMMAND_MAX_LENGTH &&
      args.length <= CUSTOM_OPEN_PROFILE_MAX_ARGS &&
      args.every((a) => a.length <= CUSTOM_OPEN_PROFILE_ARG_MAX_LENGTH);

    const parsed = ok
      ? decodeProfileOpt({ id: isEdit ? editing : `profile-${randomUUID()}`, name, command, args })
      : Option.none();

    if (Option.isNone(parsed)) {
      setError(
        !name
          ? gt("Enter a profile name.")
          : !command
            ? gt("Enter an executable name or path.")
            : gt("Invalid profile settings."),
      );

      return;
    }

    const profile = parsed.value;
    save((l) =>
      isEdit
        ? l.map((p) => (p.id === profile.id ? profile : p))
        : l.length >= CUSTOM_OPEN_PROFILE_MAX_COUNT
          ? l
          : [...l, profile],
    );
    openForm(null);
  };

  return (
    <SettingsSection
      id="custom-open-profiles"
      title={gt("Custom terminals & editors")}
      headerAction={
        editing === null ? (
          <Button
            size="sm"
            variant="outline"
            disabled={profiles.length >= CUSTOM_OPEN_PROFILE_MAX_COUNT}
            onClick={() => openForm("add")}
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            <T>Add profile</T>
          </Button>
        ) : null
      }
    >
      <SettingsRow
        title={<T>Local launch profiles</T>}
        devicePreference
        description={
          <T>
            Launch local folders and mirrors in terminal editors or shells. Stored on this device
            only and run without a shell using{" "}
            <code className="font-mono text-foreground">{"{path}"}</code> and{" "}
            <code className="font-mono text-foreground">{"{dir}"}</code>.
          </T>
        }
      >
        <div className="space-y-3 py-2">
          {profiles.length === 0 && editing === null && (
            <p className="text-xs text-muted-foreground">
              <T>
                No custom profiles yet. Add one for Emacs, Neovim, Helix, or a custom shell to show
                it in the Open in menu and file context menus.
              </T>
            </p>
          )}
          {profiles.length > 0 && (
            <ul className="divide-y divide-border/60 rounded-lg border border-border/70">
              {profiles.map((p, idx) => (
                <li
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <TerminalIcon
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="truncate text-sm font-medium text-foreground">{p.name}</div>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {fmtArgv(p.command, p.args)}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("Move {name} up", { name: p.name })}
                      disabled={idx === 0}
                      onClick={() => move(p.id, -1)}
                    >
                      <ArrowUpIcon aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("Move {name} down", { name: p.name })}
                      disabled={idx === profiles.length - 1}
                      onClick={() => move(p.id, 1)}
                    >
                      <ArrowDownIcon aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt("Edit {name}", { name: p.name })}
                      onClick={() =>
                        openForm(p.id, {
                          name: p.name,
                          command: p.command,
                          argsText: p.args.join("\n"),
                        })
                      }
                    >
                      <PencilIcon aria-hidden="true" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={gt("Delete {name}", { name: p.name })}
                      onClick={() => {
                        if (editing === p.id) openForm(null);
                        save((l) => l.filter((x) => x.id !== p.id));
                      }}
                    >
                      <Trash2Icon aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {editing !== null && (
            <form
              onSubmit={handleSubmit}
              className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-medium text-foreground">
                  {editing !== "add" ? <T>Edit profile</T> : <T>New profile</T>}
                </h4>
                {editing === "add" && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">
                      <T>Examples:</T>
                    </span>
                    {PROFILE_PRESETS.map((pr) => (
                      <Button
                        key={pr.name}
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          openForm("add", {
                            name: pr.name,
                            command: pr.command,
                            argsText: pr.args.join("\n"),
                          })
                        }
                      >
                        {pr.name}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${fid}-name`}>
                    <T>Profile name</T>
                  </Label>
                  <Input
                    id={`${fid}-name`}
                    size="sm"
                    value={draft.name}
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
                    placeholder="Emacs"
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`${fid}-cmd`}>
                    <T>Command</T>
                  </Label>
                  <Input
                    id={`${fid}-cmd`}
                    size="sm"
                    font="mono"
                    value={draft.command}
                    placeholder="ghostty"
                    onChange={(e) => patch({ command: e.target.value })}
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${fid}-args`}>
                  <T>Arguments</T>
                </Label>
                <Textarea
                  id={`${fid}-args`}
                  size="sm"
                  rows={4}
                  value={draft.argsText}
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- CLI template
                  placeholder={"-e\nemacs\n-nw\n{path}"}
                  onChange={(e) => patch({ argsText: e.target.value })}
                />
                <p className="text-xs text-muted-foreground">
                  <T>
                    One argument per line. Use <code className="font-mono">{"{path}"}</code> for the
                    target file or folder, or <code className="font-mono">{"{dir}"}</code> for its
                    folder.
                  </T>
                </p>
              </div>
              {trimmedCmd && (
                <code className="block truncate rounded bg-muted px-2 py-1 font-mono text-xs text-foreground">
                  {fmtArgv(trimmedCmd, previewArgs)}
                </code>
              )}
              {error && (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
              <div className="flex items-center justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={() => openForm(null)}>
                  <T>Cancel</T>
                </Button>
                <Button size="sm" type="submit">
                  {editing !== "add" ? <T>Save changes</T> : <T>Save profile</T>}
                </Button>
              </div>
            </form>
          )}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
