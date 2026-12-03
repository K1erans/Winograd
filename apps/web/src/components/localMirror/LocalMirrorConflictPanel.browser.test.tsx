import "~/index.css";

import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type DesktopLocalMirrorBridge,
  type DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
} from "../../hooks/useSettings";
import {
  requestLocalMirrorSafetyValveDecision,
  type LocalMirrorSafetyValveDecision,
} from "../../state/localMirrorStatus";
import {
  installMockDesktopBridge,
  makeMirrorStatus,
  makeMockLocalLauncher,
  makeMockLocalMirror,
  MOCK_SAFETY_VALVE,
} from "../../test-localMirror";
import {
  CustomOpenProfilesSettings,
  LocalMirrorsSettings,
  ProjectLocalMirrorFilterSettings,
} from "../settings/LocalMirrorsSettings";
import {
  LocalMirrorConflictPanel,
  LocalMirrorSafetyValveDialogHost,
  LocalMirrorSkippedFilesControl,
  useCommandPaletteLocalMirrorItems,
} from "./LocalMirrorConflictPanel";

const st = vi.hoisted(() => ({
  updateScoped: vi.fn(),
  dispatch: vi.fn(async () => ({ _tag: "Success", value: "local-mirror" })),
}));

vi.mock(import("../../state/session"), async (o) => ({
  ...(await o()),
  // SAFETY: test stub returns fixed env set matching mocked settings scope.
  useEnvironmentsWithScope: (() => new Set(["env-1"])) as never,
}));

vi.mock(import("../../openInDispatch"), async (o) => ({
  ...(await o()),
  // SAFETY: test stub exposes active local-mirror dispatch for CommandPaletteLocalMirrorItems.
  useOpenInDispatch: (() => ({
    canOpenLocally: true,
    desktopLocalEditors: ["vscode", "file-manager"] as const,
    dispatch: st.dispatch,
  })) as never,
}));

vi.mock(import("../settings/SettingsScopeContext"), async (o) => ({
  ...(await o()),
  // SAFETY: minimal settings scope shape for ProjectLocalMirrorFilterSettings.
  useOptionalSettingsScope: (() => ({
    scope: { kind: "global", environmentIds: [] },
    targets: [],
    environments: [],
    groups: [],
    search: {},
    singleEnvironment: true,
    selectScope: vi.fn(),
    connectedEnvironments: [{ environmentId: "env-1", label: "Prod Box" }],
  })) as never,
}));

vi.mock(import("../settings/useScopedSettings"), async (o) => ({
  ...(await o()),
  // SAFETY: implements selector overload with fixed server defaults.
  useScopedSettings: (<T = typeof DEFAULT_SERVER_SETTINGS,>(
    sel?: (s: typeof DEFAULT_SERVER_SETTINGS) => T,
  ) => {
    const v = {
      ...DEFAULT_SERVER_SETTINGS,
      localMirrorFilter: { includeGlobs: ["dist/public/**"], excludeGlobs: ["datasets/**"] },
    };

    return sel ? sel(v) : v;
  }) as never,
  useUpdateScopedSettings: () => st.updateScoped,
}));

const GIB = 1024 ** 3;

it("covers conflict panel (L5), breaker, safety valve, skipped files, filters, settings (H1), custom profiles, and command palette items", async () => {
  const [envId, root, sha] = [EnvironmentId.make("env-ui-1"), "/srv/secret-repo", "a".repeat(64)];
  const id = { environmentId: envId, workspaceRoot: root };
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch({ ...DEFAULT_CLIENT_SETTINGS });
  st.dispatch.mockClear();

  const listeners = new Set<(m: readonly DesktopLocalMirrorWorkspaceStatus[]) => void>();
  let cur: DesktopLocalMirrorWorkspaceStatus | null = null;
  let resolveHydration!: (s: DesktopLocalMirrorWorkspaceStatus | null) => void;

  const ms = (ov: Partial<DesktopLocalMirrorWorkspaceStatus>) =>
    makeMirrorStatus({ ...id, circuitBreaker: null, ...ov });

  const emit = (next: DesktopLocalMirrorWorkspaceStatus) => {
    cur = next;
    listeners.forEach((l) => l([next]));
  };

  let copied = "";

  const clipSpy = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (t) => {
    copied = t;
  });

  const ll = makeMockLocalLauncher();

  const lm = makeMockLocalMirror({
    getMirrorState: vi.fn(
      () => new Promise<DesktopLocalMirrorWorkspaceStatus | null>((r) => (resolveHydration = r)),
    ),
    listMirrors: vi.fn(async () => (cur ? [cur] : [])),
    getConflictDiff: vi.fn(async () => ({
      ok: true as const,
      relativePath: "src/shared.ts",
      reason: "divergent-edit" as const,
      localExists: true,
      remoteExists: true,
      ancestorExists: false,
      isBinary: false,
      localContent: "v=1\n",
      remoteContent: "v=2\n",
      ancestorContent: null,
      unifiedDiff: "-export const v = 2;\n+export const v = 1;\n",
      localSha256: sha,
      remoteSha256: sha,
      ancestorSha256: null,
    })),
    resolveConflict: vi.fn(async () => ({
      ok: true as const,
      relativePath: "src/shared.ts",
      resolvedAction: "keep-local" as const,
    })),
    abortMassDelete: vi.fn(async () => ({ ok: true as const })),
    downloadSkippedFile: vi.fn(async () => ({
      ok: true as const,
      localPath: "/c/v.mp4",
      sha256: sha,
      executable: false,
      sizeBytes: 25e6,
      reusedWorkspaceMirror: true,
    })),
    pinMirror: vi.fn(async ({ pinned }: { pinned: boolean }) => pinned),
    removeMirror: vi
      .fn<NonNullable<DesktopLocalMirrorBridge["removeMirror"]>>()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValue({ removed: true, action: "trashed" as const, reclaimedBytes: 500e6 }),
    clearCache: vi.fn(async () => ({
      removedCount: 2,
      recycledCount: 0,
      skippedCount: 0,
      reclaimedBytes: 512e6,
    })),
    getCacheStats: vi.fn(async () => ({
      totalBytes: 512 * 1024 * 1024,
      configuredCapBytes: 5 * GIB,
      effectiveCapBytes: 2 * GIB,
      freeDiskBytes: 20 * GIB,
      mirrorCount: 1,
      singleFileCount: 1,
      pinnedCount: 0,
      dirtyCount: 0,
      conflictedCount: 1,
      standbyCount: 0,
      pendingTrashCount: 0,
      entries: [
        {
          ...id,
          key: "m1",
          kind: "mirror" as const,
          environmentLabel: "Prod Box",
          localPath: "/cache/m/p/repo",
          openCount: 3,
          lastOpenedAt: 1000,
          lastActivityAt: 1000,
          sizeBytes: 500 * 1024 * 1024,
          pinned: false,
          active: true,
          dirty: false,
          conflictCount: 1,
        },
      ],
    })),
    getDiagnostics: vi.fn(async () => ({
      capacity: 200,
      recordedCount: 14,
      droppedCount: 0,
      activeMirrorCount: 1,
      activeSingleFileCount: 1,
      activeConflictCount: 1,
      totalSkippedLargeFiles: 1,
      echoesAbsorbed: 7,
      watcherOverflows: 1,
      lastRttMs: 24,
      avgRttMs: 31,
      lastWaveTimings: { wave0Ms: 38, wave1Ms: 210, wave2Ms: 95, wave3Ms: 140, totalMs: 483 },
      entries: [],
    })),
    onMirrorStateChange: vi.fn((l) => (listeners.add(l), () => listeners.delete(l))),
  });

  using _b = installMockDesktopBridge({ localLauncher: ll, localMirror: lm });
  let palette!: ReturnType<typeof useCommandPaletteLocalMirrorItems>;

  function PaletteProbe() {
    palette = useCommandPaletteLocalMirrorItems({ activeWorkspace: id });

    return null;
  }

  try {
    await using screen = await render(
      <div>
        <input aria-label="Active composer" />
        <PaletteProbe />
        <LocalMirrorConflictPanel {...id} />
        <LocalMirrorSafetyValveDialogHost />
        <LocalMirrorSkippedFilesControl
          {...id}
          environmentLabel="Prod Box"
          skippedFiles={[
            { relativePath: "assets/video.mp4", sizeBytes: 25 * 1024 * 1024, mtimeMs: 1000 },
            { relativePath: "assets/iso.img", sizeBytes: 150 * 1024 * 1024, mtimeMs: 1000 },
          ]}
        />
        <ProjectLocalMirrorFilterSettings />
        <LocalMirrorsSettings />
        <CustomOpenProfilesSettings />
      </div>,
      { router: "/settings/local-mirrors" },
    );

    const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));

    // 1. L5 hydration guard + conflict banner + diff + resolve
    const input = screen.getByRole("textbox", { name: "Active composer" });
    await userEvent.click(input);
    emit(
      ms({
        workspaceRoot: `${root}/`,
        state: "conflict",
        conflicts: [
          {
            relativePath: "src/shared.ts",
            reason: "divergent-edit",
            localPath: "/c/s.ts",
            conflictDirPath: "/c/.m/1",
          },
        ],
      }),
    );
    await expect.element(screen.getByText("src/shared.ts")).toBeVisible();
    resolveHydration(ms({ state: "synced" }));
    await Promise.resolve();
    await expect.element(screen.getByText("src/shared.ts")).toBeVisible();
    expect(document.activeElement).toBe(input.element());
    await click("View Diff");
    await expect.element(page.getByText("-export const v = 2;")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Keep Local" }).first());
    await vi.waitFor(() =>
      expect(lm.resolveConflict).toHaveBeenCalledWith({
        ...id,
        relativePath: "src/shared.ts",
        action: "keep-local",
      }),
    );

    // 2. Circuit breaker + Modify-vs-Delete
    emit(
      ms({
        state: "halted",
        conflicts: [
          {
            relativePath: "docs/spec.md",
            reason: "modify-delete-local",
            localPath: "/c/d.md",
            conflictDirPath: "/c/.m/2",
          },
        ],
        circuitBreaker: {
          kind: "local-mass-delete",
          direction: "local-to-remote",
          ancestorFileCount: 100,
          deletedFileCount: 55,
          remainingFileCount: 45,
          ratio: 0.55,
          sampleDeletedPaths: ["a.ts"],
          triggeredAtMs: 1e12,
        },
      }),
    );
    await expect.element(screen.getByText(/55%/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Keep Modified" })).toBeVisible();
    await click("Restore from Remote");
    await vi.waitFor(() => expect(lm.abortMassDelete).toHaveBeenCalledWith(id));

    // 3. Safety valve dialog host
    let svP: Promise<LocalMirrorSafetyValveDecision> | undefined;
    await act(() => {
      svP = requestLocalMirrorSafetyValveDecision({
        ...id,
        environmentLabel: "Prod Box",
        excludedDirectories: [],
        safetyValve: MOCK_SAFETY_VALVE,
      });
    });
    await page.getByRole("button", { name: "Exclude directory" }).first().click();
    expect(await svP!).toMatchObject({ action: "exclude-directory", directoryPath: "datasets" });

    // 4. Skipped >10 MB + >100 MB disabled + project filter globs
    await click("2 large files skipped");
    await expect.element(page.getByText("150 MB · Over 100 MB limit")).toBeVisible();
    const dlBtns = page.getByRole("button", { name: "Download" });
    await expect.element(dlBtns.nth(1)).toBeDisabled();
    await dlBtns.nth(0).click();
    expect(lm.downloadSkippedFile).toHaveBeenCalledWith({
      ...id,
      environmentLabel: "Prod Box",
      relativePath: "assets/video.mp4",
    });
    st.updateScoped.mockReset();
    await screen.getByRole("textbox", { name: "Local Mirror exclude globs" }).fill("*.parquet");
    await screen.getByRole("button", { name: "Add" }).nth(1).click();
    expect(st.updateScoped).toHaveBeenCalledWith({
      localMirrorFilter: {
        includeGlobs: ["dist/public/**"],
        excludeGlobs: ["datasets/**", "*.parquet"],
      },
    });
    await click("Remove dist/public/**");
    expect(st.updateScoped).toHaveBeenCalledWith({
      localMirrorFilter: { includeGlobs: [], excludeGlobs: ["datasets/**"] },
    });

    // 5. LocalMirrorsSettings (cap, toggles, pin, PII-safe diagnostics, H1 guarded remove retry, clear cache)
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByText(/512 MB/i)).toBeVisible();
    await expect.element(screen.getByText(/10% of 20\.0 GB/i)).toBeVisible();

    for (const n of [
      /Automatic eviction/i,
      /Sweep single files/i,
      /Predictive pre-warming/i,
      /Prefer Open over SSH/i,
    ])
      await userEvent.click(screen.getByRole("switch", { name: n }));
    expect(getClientSettings()).toMatchObject({
      localMirrorAutoEvict: false,
      localMirrorSweepSingleFilesOnQuit: false,
      localMirrorPrewarmEnabled: false,
      preferSshOpen: true,
    });
    await click(/Pin secret-repo/i);
    await vi.waitFor(() => expect(lm.pinMirror).toHaveBeenCalledWith({ ...id, pinned: true }));
    await click(/Copy Diagnostics/i);
    await vi.waitFor(() => expect(copied).toContain('"echoesAbsorbed": 7'));
    expect(copied).not.toContain(root);
    const rmBtn = screen.getByRole("button", { name: /Remove secret-repo/i });
    await userEvent.click(rmBtn);
    await expect.element(rmBtn).toBeEnabled();
    await userEvent.click(rmBtn);
    await vi.waitFor(() =>
      expect(lm.removeMirror).toHaveBeenLastCalledWith({ ...id, force: false }),
    );
    await click(/Clear Cache/i);
    await vi.waitFor(() => expect(lm.clearCache).toHaveBeenCalledTimes(1));

    // 6. CommandPaletteLocalMirrorItems workspace commands + submenu H1 guarded remove
    await palette.localMirrorActions.find((a) => a.title === "Open Workspace Locally")!.run();
    expect(st.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "open-editor",
        targetPath: root,
        transport: "local-mirror",
      }),
    );
    await palette.localMirrorActions.find((a) => a.title === "Copy Local Workspace Path")!.run();
    expect(ll.copyPath).toHaveBeenCalledWith("/cache/m/env-1/repo");
    const sub = palette.localMirrorItem!.groups[0]!.items[0]!;

    if (sub.kind !== "submenu") throw new Error("expected submenu");

    const runSub = (v: string) => {
      const item = sub.groups[0]!.items.find((i) => i.value === v);

      if (item?.kind !== "action") throw new Error(`missing action ${v}`);

      return item.run();
    };

    await runSub("local-mirror:open");
    expect(ll.openPath).toHaveBeenCalledWith({ path: "/cache/m/env-1/repo", editor: "vscode" });
    await runSub("local-mirror:remove");
    expect(lm.removeMirror).toHaveBeenLastCalledWith({ ...id, force: false });

    // 7. CustomOpenProfilesSettings CRUD + reorder
    await click("Add profile");
    await click("Emacs");
    await click("Save profile");
    await expect.element(screen.getByText("ghostty -e emacs -nw {path}")).toBeVisible();
    await click("Add profile");
    await userEvent.fill(screen.getByLabelText("Profile name"), "Neovim");
    await userEvent.fill(screen.getByLabelText("Command"), "kitty");
    await click("Save profile");
    await click("Move Neovim up");
    expect(getClientSettings().customOpenProfiles.map((p) => p.name)).toEqual(["Neovim", "Emacs"]);
    await click("Delete Emacs");
    expect(getClientSettings().customOpenProfiles.map((p) => p.name)).toEqual(["Neovim"]);
  } finally {
    clipSpy.mockRestore();
    await persistClientSettingsPatch({ ...DEFAULT_CLIENT_SETTINGS });
  }
});
