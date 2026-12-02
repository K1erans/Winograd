import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type DesktopLocalLauncherBridge,
  type DesktopLocalMirrorBridge,
  type DesktopLocalMirrorCacheStats,
  type DesktopLocalMirrorDiagnosticsSnapshot,
  type DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
} from "../../hooks/useSettings";
import { LocalMirrorsSettings } from "./LocalMirrorsSettings";

const GIB = 1024 * 1024 * 1024;

async function resetLocalMirrorSettings() {
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch({
    localMirrorMaxCacheBytes: DEFAULT_CLIENT_SETTINGS.localMirrorMaxCacheBytes,
    localMirrorAutoEvict: DEFAULT_CLIENT_SETTINGS.localMirrorAutoEvict,
    localMirrorSweepSingleFilesOnQuit: DEFAULT_CLIENT_SETTINGS.localMirrorSweepSingleFilesOnQuit,
    localMirrorPrewarmEnabled: DEFAULT_CLIENT_SETTINGS.localMirrorPrewarmEnabled,
    preferSshOpen: DEFAULT_CLIENT_SETTINGS.preferSshOpen,
  });
}

describe("LocalMirrorsSettings", () => {
  it("displays live cache usage vs clamped cap, updates retention/pre-warm/SSH settings, manages mirrors, lists skipped >10MB files, clears cache, and copies PII-safe diagnostics", async () => {
    const envId = EnvironmentId.make("env-settings-test");
    await resetLocalMirrorSettings();

    let stats: DesktopLocalMirrorCacheStats = {
      totalBytes: 512 * 1024 * 1024,
      configuredCapBytes: 5 * GIB,
      effectiveCapBytes: 2 * GIB,
      freeDiskBytes: 20 * GIB,
      mirrorCount: 1,
      singleFileCount: 1,
      pinnedCount: 0,
      dirtyCount: 0,
      conflictedCount: 1,
      standbyCount: 1,
      pendingTrashCount: 0,
      entries: [
        {
          key: "mirror-1",
          kind: "mirror",
          environmentId: envId,
          environmentLabel: "Prod Box",
          workspaceRoot: "/srv/secret-repo",
          localPath: "/cache/m/prod/secret-repo",
          openCount: 4,
          lastOpenedAt: 100_000,
          lastActivityAt: 100_000,
          sizeBytes: 500 * 1024 * 1024,
          pinned: false,
          active: true,
          dirty: false,
          conflictCount: 1,
        },
      ],
    };

    const activeMirrors: readonly DesktopLocalMirrorWorkspaceStatus[] = [
      {
        environmentId: envId,
        workspaceRoot: "/srv/secret-repo",
        localPath: "/cache/m/prod/secret-repo",
        state: "conflict",
        syncedFiles: 120,
        skippedLargeFiles: 2,
        skippedLargeFileEntries: [
          { relativePath: "assets/model.bin", sizeBytes: 18 * 1024 * 1024, mtimeMs: 100_000 },
          { relativePath: "datasets/train.parquet", sizeBytes: 25 * 1024 * 1024, mtimeMs: 100_000 },
        ],
        conflicts: [
          {
            relativePath: "src/app.ts",
            reason: "divergent-edit",
            localPath: "/cache/m/prod/secret-repo/src/app.ts",
            conflictDirPath: "/cache/.meta/conflicts/1",
          },
        ],
        readOnly: false,
      },
    ];

    const diagnostics: DesktopLocalMirrorDiagnosticsSnapshot = {
      capacity: 200,
      recordedCount: 14,
      droppedCount: 0,
      activeMirrorCount: 1,
      activeSingleFileCount: 1,
      activeConflictCount: 1,
      totalSkippedLargeFiles: 2,
      echoesAbsorbed: 7,
      watcherOverflows: 1,
      lastRttMs: 24,
      avgRttMs: 31,
      lastWaveTimings: {
        wave0Ms: 38,
        wave1Ms: 210,
        wave2Ms: 95,
        wave3Ms: 140,
        totalMs: 483,
      },
      entries: [
        {
          id: 1,
          timestampMs: 100_000,
          kind: "pack-hydrate",
          durationMs: 483,
          fileCount: 120,
          skippedLargeFiles: 2,
        },
        {
          id: 2,
          timestampMs: 100_500,
          kind: "watcher-overflow",
          reason: "watcher_overflow",
        },
      ],
    };

    const pinMirror = vi.fn(async ({ pinned }: { pinned: boolean }) => {
      stats = {
        ...stats,
        pinnedCount: pinned ? 1 : 0,
        entries: stats.entries.map((entry) => ({ ...entry, pinned })),
      };

      return pinned;
    });

    const removeMirror = vi.fn(async () => {
      stats = { ...stats, totalBytes: 0, mirrorCount: 0, entries: [] };

      return { removed: true, action: "trashed" as const, reclaimedBytes: 500 * 1024 * 1024 };
    });

    const clearCache = vi.fn(async () => {
      stats = { ...stats, totalBytes: 0, mirrorCount: 0, singleFileCount: 0, entries: [] };

      return {
        removedCount: 2,
        recycledCount: 0,
        skippedCount: 0,
        reclaimedBytes: 512 * 1024 * 1024,
      };
    });

    const getCacheStats = vi.fn(async () => stats);
    const getDiagnostics = vi.fn(async () => diagnostics);

    const materializeFile = vi.fn(async () => ({
      ok: true as const,
      localPath: "/cache/m/prod/secret-repo/assets/model.bin",
      sha256: "b".repeat(64),
      executable: false,
      sizeBytes: 18 * 1024 * 1024,
    }));

    const localLauncher: DesktopLocalLauncherBridge = {
      probeEditors: vi.fn(async () => ["vscode", "file-manager"] as const),
      openPath: vi.fn(async () => ({ ok: true as const })),
      openProfile: vi.fn(async () => ({ ok: true as const })),
      copyPath: vi.fn(async () => ({ ok: true as const })),
      openInTerminal: vi.fn(async () => ({ ok: true as const })),
    };

    const localMirror: DesktopLocalMirrorBridge = {
      materializeFile,
      closeFile: vi.fn(async () => undefined),
      listStatus: vi.fn(async () => []),
      openWorkspace: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/m/prod/secret-repo",
        syncedFiles: 120,
        skippedLargeFiles: 2,
        conflictCount: 1,
      })),
      stopMirror: vi.fn(async () => undefined),
      getMirrorState: vi.fn(async () => activeMirrors[0]!),
      listMirrors: vi.fn(async () => activeMirrors),
      pinMirror,
      removeMirror,
      clearCache,
      getCacheStats,
      getDiagnostics,
      onAccessRequest: vi.fn(() => () => undefined),
      resolveAccess: vi.fn(async () => undefined),
      onStatusChange: vi.fn(() => () => undefined),
      onMirrorStateChange: vi.fn(() => () => undefined),
    };

    let copiedText = "";

    const clipboardSpy = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copiedText = text;
      });

    const previousDesktopBridge = window.desktopBridge;

    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {
        getClientSettings: async () => null,
        setClientSettings: async () => undefined,
        getLocalEnvironmentEnabled: () => false,
        getLocalEnvironmentBootstraps: () => [],
        localLauncher,
        localMirror,
      },
    });

    try {
      await using screen = await render(<LocalMirrorsSettings />, {
        router: "/settings/local-mirrors",
      });

      // Live disk usage & auto-clamped effective cap displayed
      await expect.element(screen.getByText(/512 MB/i)).toBeVisible();
      await expect.element(screen.getByText(/2\.00 GB/i)).toBeVisible();
      await expect.element(screen.getByText(/10% of 20\.0 GB/i)).toBeVisible();

      // Skipped > 10 MB files list & count displayed
      await expect.element(screen.getByText("assets/model.bin")).toBeVisible();
      await expect.element(screen.getByText("datasets/train.parquet")).toBeVisible();

      // Toggle retention / pre-warm / prefer SSH settings
      await userEvent.click(screen.getByRole("switch", { name: /Automatic eviction/i }));
      expect(getClientSettings().localMirrorAutoEvict).toBe(false);

      await userEvent.click(screen.getByRole("switch", { name: /Sweep single files on quit/i }));
      expect(getClientSettings().localMirrorSweepSingleFilesOnQuit).toBe(false);

      await userEvent.click(screen.getByRole("switch", { name: /Predictive pre-warming/i }));
      expect(getClientSettings().localMirrorPrewarmEnabled).toBe(false);

      await userEvent.click(screen.getByRole("switch", { name: /Prefer Open over SSH/i }));
      expect(getClientSettings().preferSshOpen).toBe(true);

      // Pin mirror
      await userEvent.click(screen.getByRole("button", { name: /Pin secret-repo/i }));
      await vi.waitFor(() =>
        expect(pinMirror).toHaveBeenCalledWith({
          environmentId: envId,
          workspaceRoot: "/srv/secret-repo",
          pinned: true,
        }),
      );

      // Copy Diagnostics produces PII-safe JSON (no workspace/file paths)
      await userEvent.click(screen.getByRole("button", { name: /Copy Diagnostics/i }));
      await vi.waitFor(() => expect(copiedText.length).toBeGreaterThan(0));
      expect(copiedText).toContain('"echoesAbsorbed": 7');
      expect(copiedText).toContain('"watcherOverflows": 1');
      expect(copiedText).toContain('"wave1Ms": 210');
      expect(copiedText).not.toContain("/srv/secret-repo");
      expect(copiedText).not.toContain("assets/model.bin");

      // Remove mirror
      await userEvent.click(screen.getByRole("button", { name: /Remove secret-repo/i }));
      await vi.waitFor(() =>
        expect(removeMirror).toHaveBeenCalledWith({
          environmentId: envId,
          workspaceRoot: "/srv/secret-repo",
          force: true,
        }),
      );

      // Clear Cache
      await userEvent.click(screen.getByRole("button", { name: /Clear Cache/i }));
      await vi.waitFor(() => expect(clearCache).toHaveBeenCalledTimes(1));
    } finally {
      clipboardSpy.mockRestore();
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: previousDesktopBridge,
      });
      await resetLocalMirrorSettings();
    }
  });
});
