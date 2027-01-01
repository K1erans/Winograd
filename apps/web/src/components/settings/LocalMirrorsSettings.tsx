import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CUSTOM_OPEN_PROFILE_ARG_MAX_LENGTH,
  CUSTOM_OPEN_PROFILE_COMMAND_MAX_LENGTH,
  CUSTOM_OPEN_PROFILE_MAX_COUNT,
  CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH,
  CustomOpenProfile,
  CustomOpenProfileId,
  dedupeCustomOpenProfiles,
} from "@t3tools/contracts/customOpenProfile";
import type {
  DesktopLocalMirrorCacheStats,
  DesktopLocalMirrorDiagnosticsSnapshot,
} from "@t3tools/contracts/ipc";
import { DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES } from "@t3tools/contracts/settings";
import {
  normalizeLocalMirrorFilterOverrides,
  normalizeLocalMirrorGlob,
} from "@t3tools/shared/localMirrorFilter";
import { fileDisplayName } from "@t3tools/shared/path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, part, plural, useGT } from "gt-react";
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
import * as LM from "../../state/localMirrorStatus";
import { describeMirrorBadge } from "../localMirror/LocalMirrorConflictPanel";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import * as SL from "./settingsLayout";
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
  const live = LM.useLocalMirrorSnapshot();
  const s = useClientSettings();
  const bridge = typeof window !== "undefined" ? window.desktopBridge?.localMirror : undefined;

  const [data, setData] = useState<{
    stats: DesktopLocalMirrorCacheStats | null;
    diag: DesktopLocalMirrorDiagnosticsSnapshot | null;
  }>({ stats: null, diag: null });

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
      if (!dead) setData((p) => ({ stats: cs ?? p.stats, diag: dg ?? p.diag }));
    });

    return () => void (dead = true);
  }, [bridge, tick]);

  if (!bridge) {
    const desc = gt`Local Mirrors sync remote workspaces directly to your SSD without SSH. Open Winograd Desktop to configure mirror cache settings and diagnostics.`;

    return (
      <SL.SettingsPageContainer>
        <SL.SettingsSection {...setting("local-mirrors-cache")}>
          <SL.SettingsRow title={gt`Available in Winograd Desktop`} description={desc} />
        </SL.SettingsSection>
      </SL.SettingsPageContainer>
    );
  }

  const { stats, diag } = data;
  const refresh = () => setTick((n) => n + 1);

  const envLabel = (id: EnvironmentId, fb?: string) =>
    environments.find((e) => e.environmentId === id)?.label ?? fb ?? id;

  const runBusy = <T,>(key: string, work: () => Promise<T>) => {
    setBusyKey(key);
    void work()
      .catch(() => undefined)
      .finally(() => (setBusyKey(null), refresh()));
  };

  const capBytes = stats?.effectiveCapBytes ?? s.localMirrorMaxCacheBytes;
  const totalBytes = stats?.totalBytes ?? 0;
  const pct = capBytes > 0 ? Math.min(100, Math.round((totalBytes / capBytes) * 100)) : 0;
  const defGb = DEFAULT_LOCAL_MIRROR_MAX_CACHE_BYTES / GIB;
  const capGb = CAP_GBS.find((g) => g * GIB === s.localMirrorMaxCacheBytes) ?? defGb;
  const mirrors = (stats?.entries ?? []).filter((e) => e.kind === "mirror");
  const w = diag?.lastWaveTimings;

  const skippedRows = live.mirrors.flatMap((m) =>
    (m.skippedLargeFileEntries ?? []).map((e) => ({
      environmentId: m.environmentId,
      workspaceRoot: m.workspaceRoot,
      ...e,
    })),
  );

  const onClear = () =>
    bridge.clearCache &&
    runBusy("clear", async () => {
      const r = await bridge.clearCache!({ includePinned: false });
      const count = r.removedCount + r.recycledCount;
      const size = formatBytes(r.reclaimedBytes);

      const description = gt`${plural(
        { count },
        {
          one: part`Removed ${{ count }} entry (${{ size }} reclaimed).`,
          other: part`Removed ${{ count }} entries (${{ size }} reclaimed).`,
        },
      )}`;

      toastManager.add({ type: "success", title: gt`Cleared Local Mirror cache`, description });
    });

  const onCopyDiag = () =>
    diag &&
    void writeTextToClipboard(JSON.stringify({ piiRedacted: true, ...diag }, null, 2)).then(
      () => toastManager.add({ type: "success", title: gt`Copied Diagnostics` }),
      () =>
        toastManager.add({
          type: "error",
          title: gt`Failed to copy diagnostics to the clipboard.`,
        }),
    );

  const skipN =
    diag?.totalSkippedLargeFiles ?? live.mirrors.reduce((n, m) => n + m.skippedLargeFiles, 0);

  const diagTiles: ReadonlyArray<readonly [string, string, boolean?]> = [
    [gt`Wave 0 / Wave 1`, `${fmtMs(w?.wave0Ms)} / ${fmtMs(w?.wave1Ms)}`],
    [gt`Wave 2 / Wave 3`, `${fmtMs(w?.wave2Ms)} / ${fmtMs(w?.wave3Ms)}`],
    [gt`RTT (Last / Avg)`, `${fmtMs(diag?.lastRttMs)} / ${fmtMs(diag?.avgRttMs)}`],
    [gt`Echoes absorbed`, String(diag?.echoesAbsorbed ?? 0)],
    [gt`Watcher overflows`, String(diag?.watcherOverflows ?? 0), (diag?.watcherOverflows ?? 0) > 0],
    [gt`Skipped > 10 MB`, String(skipN)],
    [
      gt`Active conflicts`,
      String(diag?.activeConflictCount ?? 0),
      (diag?.activeConflictCount ?? 0) > 0,
    ],
    [gt`Ring buffer`, diag ? `${diag.entries.length}/${diag.capacity}` : "0/200"],
  ];

  const toggles = [
    [
      "localMirrorAutoEvict",
      gt`Automatic eviction`,
      gt`Automatically evict idle, unpinned mirrors using frequency and recency TTLs to stay under the cache cap.`,
      s.localMirrorAutoEvict,
    ],
    [
      "localMirrorSweepSingleFilesOnQuit",
      gt`Sweep single files on quit`,
      gt`Clean up clean On-Demand Local Files when quitting Winograd Desktop.`,
      s.localMirrorSweepSingleFilesOnQuit,
    ],
    [
      "localMirrorPrewarmEnabled",
      gt`Predictive pre-warming`,
      gt`Silently pre-warm Wave 0+1 caches and worktree deltas in the background. Turn off on metered networks.`,
      s.localMirrorPrewarmEnabled,
    ],
    [
      "preferSshOpen",
      gt`Prefer Open over SSH`,
      gt`Use Open over SSH as the default action when an SSH route exists instead of Open Locally.`,
      s.preferSshOpen,
    ],
  ] as const;

  const [used, cap] = [formatBytes(totalBytes), formatBytes(capBytes)];

  const clamped =
    stats?.freeDiskBytes != null && stats.effectiveCapBytes < stats.configuredCapBytes;

  const usageDesc = clamped
    ? gt`Using ${{ used }} of ${{ cap }} effective cap (auto-clamped to 10% of ${{ free: formatBytes(stats.freeDiskBytes!) }} free disk).`
    : gt`Using ${{ used }} of ${{ cap }} cache cap.`;

  const usageStatus = stats
    ? gt`${plural(
        { mirrors: stats.mirrorCount },
        {
          one: part`${{ mirrors: stats.mirrorCount }} mirror`,
          other: part`${{ mirrors: stats.mirrorCount }} mirrors`,
        },
      )} · ${plural(
        { files: stats.singleFileCount },
        {
          one: part`${{ files: stats.singleFileCount }} single file`,
          other: part`${{ files: stats.singleFileCount }} single files`,
        },
      )} · ${{ pinned: stats.pinnedCount }} pinned`
    : undefined;

  const onCap = (v: string | null) => {
    const n = Number(v);

    if (!Number.isFinite(n) || n <= 0) return;
    updateClientSettings({ localMirrorMaxCacheBytes: n });
    refresh();
  };

  const capDesc = gt`Maximum local SSD space for synced mirrors. Always auto-clamped to at most 10% of free disk space.`;

  const clearBtn = (
    <Button
      size="xs"
      variant="destructive-outline"
      disabled={busyKey === "clear" || !bridge.clearCache}
      onClick={onClear}
    >
      <Trash2Icon className="size-3.5" />
      <T>Clear Cache</T>
    </Button>
  );

  const diagActions = (
    <div className="flex items-center gap-1.5">
      <Button size="xs" variant="ghost" aria-label={gt`Refresh diagnostics`} onClick={refresh}>
        <RefreshCwIcon className="size-3.5" />
      </Button>
      <Button size="xs" variant="outline" disabled={diag === null} onClick={onCopyDiag}>
        <CopyIcon className="size-3.5" />
        <T>Copy Diagnostics</T>
      </Button>
    </div>
  );

  return (
    <SL.SettingsPageContainer>
      <SL.SettingsSection {...setting("local-mirrors-cache")} headerAction={clearBtn}>
        <SL.SettingsRow title={gt`Local disk usage`} description={usageDesc} status={usageStatus}>
          <div
            role="progressbar"
            aria-label={gt`Local Mirror cache usage`}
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
        </SL.SettingsRow>
        <SL.SettingsRow
          title={gt`Cache size cap`}
          description={capDesc}
          devicePreference
          control={
            <Select value={String(capGb * GIB)} onValueChange={onCap}>
              <SelectTrigger aria-label={gt`Cache size cap`} size="sm">
                <SelectValue>{gt`${{ gb: capGb }} GB`}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {CAP_GBS.map((gb) => (
                  <SelectItem key={gb} value={String(gb * GIB)}>
                    {gt`${{ gb }} GB`}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      </SL.SettingsSection>
      <SL.SettingsSection {...setting("local-mirrors-retention")}>
        {toggles.map(([key, title, desc, checked]) => (
          <SL.SettingsRow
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
      </SL.SettingsSection>
      <SL.SettingsSection {...setting("local-mirrors-list")}>
        {mirrors.length === 0 ? (
          <SL.SettingsRow
            title={gt`No cached mirrors`}
            description={gt`Open a remote workspace locally from any thread header to create a Local Mirror.`}
          />
        ) : (
          mirrors.map((e) => {
            const name = fileDisplayName(e.workspaceRoot);
            const cur = LM.findLocalMirror(live.mirrors, e.environmentId, e.workspaceRoot);
            const [variant, statusLabel] = describeMirrorBadge(cur, gt, e.dirty);
            const busy = busyKey === e.key;
            const id = { environmentId: e.environmentId, workspaceRoot: e.workspaceRoot };

            const onPin = () =>
              runBusy(e.key, () => bridge.pinMirror!({ ...id, pinned: !e.pinned }));

            const rmIn = {
              ...id,
              pendingLocalChanges: cur?.pendingLocalChanges ?? (e.dirty ? 1 : 0),
              conflictCount: cur?.conflicts.length ?? e.conflictCount,
            };

            const onRm = () => runBusy(e.key, () => LM.removeLocalMirror(rmIn));
            const pinAria = e.pinned ? gt`Unpin ${{ name }}` : gt`Pin ${{ name }}`;

            const size = formatBytes(e.sizeBytes);

            const st = gt`${{ size }} · ${plural(
              { opens: e.openCount },
              {
                one: part`${{ opens: e.openCount }} open`,
                other: part`${{ opens: e.openCount }} opens`,
              },
            )}`;

            const title = (
              <span className="flex flex-wrap items-center gap-1.5">
                {name}
                <Badge size="sm" variant={variant}>
                  {statusLabel}
                </Badge>
                {e.pinned && (
                  <Badge size="sm" variant="info">
                    {gt`Pinned`}
                  </Badge>
                )}
              </span>
            );

            const ctrl = (
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Reveal ${{ name }}`}
                  disabled={busy}
                  onClick={() => LM.revealLocalMirrorPath(e.localPath)}
                >
                  <FolderOpenIcon className="size-3.5" />
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  aria-label={pinAria}
                  disabled={busy || !bridge.pinMirror}
                  onClick={onPin}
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
                  aria-label={gt`Remove ${{ name }}`}
                  disabled={busy}
                  onClick={onRm}
                >
                  <Trash2Icon className="size-3.5" />
                  <T>Remove</T>
                </Button>
              </div>
            );

            return (
              <SL.SettingsRow
                key={e.key}
                title={title}
                description={
                  <span className="font-mono text-2xs">
                    {envLabel(e.environmentId, e.environmentLabel)} · {e.workspaceRoot}
                  </span>
                }
                status={st}
                control={ctrl}
              />
            );
          })
        )}
      </SL.SettingsSection>
      <SL.SettingsSection {...setting("local-mirrors-skipped")}>
        {skippedRows.length === 0 ? (
          <SL.SettingsRow
            title={gt`No skipped large files`}
            description={gt`Files larger than 10 MB are skipped during bulk mirror sync and listed here for on-demand download.`}
          />
        ) : (
          skippedRows.map((file) => {
            const key = `large:${file.environmentId}:${file.workspaceRoot}:${file.relativePath}`;
            const onDl = () => runBusy(key, () => LM.downloadSkippedLocalMirrorFile(file));

            return (
              <SL.SettingsRow
                key={key}
                title={<code className="font-mono text-xs">{file.relativePath}</code>}
                description={`${envLabel(file.environmentId)} · ${fileDisplayName(file.workspaceRoot)}`}
                status={formatBytes(file.sizeBytes)}
                control={
                  <Button size="xs" variant="outline" disabled={busyKey === key} onClick={onDl}>
                    <DownloadIcon className="size-3.5" />
                    <T>Download</T>
                  </Button>
                }
              />
            );
          })
        )}
      </SL.SettingsSection>
      <SL.SettingsSection {...setting("local-mirrors-diagnostics")} headerAction={diagActions}>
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
      </SL.SettingsSection>
    </SL.SettingsPageContainer>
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
  const setting = useSearchableSetting();
  const f = normalizeLocalMirrorFilterOverrides(useScopedSettings((s) => s.localMirrorFilter));
  const update = useUpdateScopedSettings();
  const [drafts, setDrafts] = useState({ includeGlobs: "", excludeGlobs: "" });

  const rows = [
    [
      "includeGlobs",
      "project-local-mirror-include-globs",
      gt`Include globs`,
      gt`Re-include specific paths inside default excluded folders (for example, dist/public/**).`,
      gt`Clear include globs`,
      gt`Local Mirror include globs`,
      gt`dist/public/**`,
    ],
    [
      "excludeGlobs",
      "project-local-mirror-exclude-globs",
      gt`Exclude globs`,
      gt`Skip additional heavy directories or file patterns during bulk Local Mirror sync (for example, datasets/** or *.parquet).`,
      gt`Clear exclude globs`,
      gt`Local Mirror exclude globs`,
      gt`datasets/**`,
    ],
  ] as const;

  return (
    <SL.SettingsSection title={gt`Local Mirror filters`}>
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          Local Mirror syncs workspace files and dotfiles by default, skipping built-in heavy build
          or dependency folders and files over 10 MB. VCS metadata (.git) and internal server files
          are always blocked.
        </T>
      </p>
      {rows.map(([field, searchId, title, desc, clearLbl, aria, placeholder]) => {
        const patterns = f[field];
        const draft = drafts[field];

        const set = (next: readonly string[]) =>
          update({
            localMirrorFilter: normalizeLocalMirrorFilterOverrides({ ...f, [field]: next }),
          });

        const add = () => {
          const cleaned = normalizeLocalMirrorGlob(draft);

          if (cleaned === null) return;

          if (!patterns.includes(cleaned)) set([...patterns, cleaned]);
          setDrafts((d) => ({ ...d, [field]: "" }));
        };

        const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key !== "Enter") return;
          e.preventDefault();
          add();
        };

        const reset =
          patterns.length > 0 ? (
            <SL.SettingResetButton
              ariaLabel={clearLbl}
              disabled={disabled}
              onClick={() => set([])}
            />
          ) : null;

        return (
          <SL.SettingsRow
            key={field}
            serverScoped
            settingKeys={["localMirrorFilter"]}
            {...setting(searchId)}
            title={title}
            description={desc}
            resetAction={reset}
          >
            <div className="mt-2.5 flex flex-col gap-2 pb-1">
              <div className="flex items-center gap-2">
                <Input
                  size="sm"
                  value={draft}
                  disabled={disabled}
                  aria-label={aria}
                  placeholder={placeholder}
                  onChange={(e) => setDrafts((d) => ({ ...d, [field]: e.target.value }))}
                  onKeyDown={onKey}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled || !draft.trim()}
                  onClick={add}
                >
                  <PlusIcon aria-hidden="true" className="size-3.5" />
                  <T>Add</T>
                </Button>
              </div>
              {patterns.length > 0 && (
                <ul className="flex flex-wrap gap-1.5">
                  {patterns.map((pat) => (
                    <li
                      key={pat}
                      className="flex items-center gap-1 rounded-md border border-border/60 bg-muted/30 py-0.5 pl-2 pr-0.5 font-mono text-xs"
                    >
                      {pat}
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost-muted"
                        disabled={disabled}
                        aria-label={gt`Remove ${{ pattern: pat }}`}
                        onClick={() => set(patterns.filter((x) => x !== pat))}
                      >
                        <XIcon aria-hidden="true" className="size-3" />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </SL.SettingsRow>
        );
      })}
    </SL.SettingsSection>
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
  const trimmedCmd = draft.command.trim();

  const save = (fn: (l: ReadonlyArray<CustomOpenProfile>) => ReadonlyArray<CustomOpenProfile>) =>
    void persistClientSettingsUpdate((c) => ({
      ...c,
      customOpenProfiles: [...fn(dedupeCustomOpenProfiles(c.customOpenProfiles))],
    }));

  const move = (id: CustomOpenProfileId, d: -1 | 1) =>
    save((l) => {
      const i = l.findIndex((p) => p.id === id);

      if (i === -1 || i + d < 0 || i + d >= l.length) return l;
      const next = [...l];
      next.splice(i + d, 0, next.splice(i, 1)[0]!);

      return next;
    });

  const openForm = (next: "add" | CustomOpenProfileId | null, nextDraft = EMPTY_DRAFT) => (
    setEditing(next),
    setDraft(nextDraft),
    setError(null)
  );

  const patch = (p: Partial<typeof EMPTY_DRAFT>) => (setDraft({ ...draft, ...p }), setError(null));

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    const [name, command, args] = [
      draft.name.trim(),
      draft.command.trim(),
      parseArgs(draft.argsText),
    ];

    const isEdit = editing !== null && editing !== "add";

    const parsed = args.every((a) => a.length <= CUSTOM_OPEN_PROFILE_ARG_MAX_LENGTH)
      ? decodeProfileOpt({
          id: isEdit ? editing : `profile-${randomUUID()}`,
          name,
          command,
          args,
        })
      : Option.none();

    if (Option.isNone(parsed))
      return setError(
        !name
          ? gt`Enter a profile name.`
          : !command
            ? gt`Enter an executable name or path.`
            : gt`Invalid profile settings.`,
      );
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

  const addBtn =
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
    ) : null;

  return (
    <SL.SettingsSection
      id="custom-open-profiles"
      title={gt`Custom terminals & editors`}
      headerAction={addBtn}
    >
      <SL.SettingsRow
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
              {profiles.map((p, idx) => {
                const onEdit = () =>
                  openForm(p.id, { name: p.name, command: p.command, argsText: p.args.join("\n") });

                const onDel = () => (
                  editing === p.id && openForm(null),
                  save((l) => l.filter((x) => x.id !== p.id))
                );

                const actions = [
                  [
                    gt`Move ${{ name: p.name }} up`,
                    ArrowUpIcon,
                    () => move(p.id, -1),
                    idx === 0,
                    false,
                  ],
                  [
                    gt`Move ${{ name: p.name }} down`,
                    ArrowDownIcon,
                    () => move(p.id, 1),
                    idx === profiles.length - 1,
                    false,
                  ],
                  [gt`Edit ${{ name: p.name }}`, PencilIcon, onEdit, false, false],
                  [gt`Delete ${{ name: p.name }}`, Trash2Icon, onDel, false, true],
                ] as const;

                return (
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
                      {actions.map(([label, Icon, onClick, disabled, destructive]) => (
                        <Button
                          key={label}
                          size="icon-xs"
                          variant={destructive ? "ghost-destructive" : "ghost-muted"}
                          aria-label={label}
                          disabled={disabled}
                          onClick={onClick}
                        >
                          <Icon aria-hidden="true" />
                        </Button>
                      ))}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {editing !== null && (
            <form
              onSubmit={handleSubmit}
              className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-medium text-foreground">
                  {editing !== "add" ? <T>Edit profile</T> : gt`New profile`}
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
                    maxLength={CUSTOM_OPEN_PROFILE_NAME_MAX_LENGTH}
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
                    maxLength={CUSTOM_OPEN_PROFILE_COMMAND_MAX_LENGTH}
                    value={draft.command}
                    placeholder="ghostty"
                    onChange={(e) => patch({ command: e.target.value })}
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${fid}-args`}>{gt`Arguments`}</Label>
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
                  {fmtArgv(trimmedCmd, parseArgs(draft.argsText))}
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
      </SL.SettingsRow>
    </SL.SettingsSection>
  );
}
