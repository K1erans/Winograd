import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopLocalMirrorBridge,
  DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts/ipc";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import * as Settings from "../../hooks/useSettings";
import {
  requestLocalMirrorSafetyValveDecision,
  type LocalMirrorSafetyValveDecision,
} from "../../state/localMirrorStatus";
import * as T from "../../test-localMirror";
import * as S from "../settings/LocalMirrorsSettings";
import * as P from "./LocalMirrorConflictPanel";

const st = vi.hoisted(() => ({
  updateScoped: vi.fn(),
  dispatch: vi.fn(async () => ({ _tag: "Success", value: "local-mirror" })),
}));

// SAFETY: minimal test stubs for session, dispatch, and scoped settings.
vi.mock(import("../../state/session"), async (o) => ({
  ...(await o()),
  useEnvironmentsWithScope: (() => new Set(["env-1"])) as never,
}));

// SAFETY: test stub exposes active local-mirror dispatch for CommandPaletteLocalMirrorItems.
vi.mock(import("../../openInDispatch"), async (o) => ({
  ...(await o()),
  useOpenInDispatch: (() => ({
    canOpenLocally: true,
    desktopLocalEditors: ["vscode", "file-manager"] as const,
    dispatch: st.dispatch,
  })) as never,
}));

// SAFETY: minimal settings scope shape for ProjectLocalMirrorFilterSettings.
vi.mock(import("../settings/SettingsScopeContext"), async (o) => ({
  ...(await o()),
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

// SAFETY: implements selector overload with fixed server defaults.
vi.mock(import("../settings/useScopedSettings"), async (o) => ({
  ...(await o()),
  useScopedSettings: (<TV = typeof DEFAULT_SERVER_SETTINGS,>(
    sel?: (s: typeof DEFAULT_SERVER_SETTINGS) => TV,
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
  await Settings.ensureClientSettingsHydrated();
  await Settings.persistClientSettingsPatch({ ...DEFAULT_CLIENT_SETTINGS });
  st.dispatch.mockClear();

  const listeners = new Set<(m: readonly DesktopLocalMirrorWorkspaceStatus[]) => void>();
  let cur: DesktopLocalMirrorWorkspaceStatus | null = null;
  let resolveHydration!: (s: DesktopLocalMirrorWorkspaceStatus | null) => void;

  const ms = (ov: Partial<DesktopLocalMirrorWorkspaceStatus>) =>
    T.makeMirrorStatus({ ...id, circuitBreaker: null, ...ov });

  const emit = (next: DesktopLocalMirrorWorkspaceStatus) => (
    (cur = next),
    listeners.forEach((l) => l([next]))
  );

  let copied = "";

  const clipSpy = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockImplementation(async (t) => void (copied = t));

  const ll = T.makeMockLocalLauncher();

  const diffRes = {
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
  };

  const entry = {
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
  };

  const cacheStats = {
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
    entries: [entry],
  };

  const diag = {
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
  };

  const dlRes = {
    ok: true as const,
    localPath: "/c/v.mp4",
    sha256: sha,
    executable: false,
    sizeBytes: 25e6,
    reusedWorkspaceMirror: true,
  };

  const lm = T.makeMockLocalMirror({
    getMirrorState: vi.fn(
      () => new Promise<DesktopLocalMirrorWorkspaceStatus | null>((r) => (resolveHydration = r)),
    ),
    listMirrors: vi.fn(async () => (cur ? [cur] : [])),
    getConflictDiff: vi.fn(async () => diffRes),
    resolveConflict: vi.fn(async () => ({
      ok: true as const,
      relativePath: "src/shared.ts",
      resolvedAction: "keep-local" as const,
    })),
    abortMassDelete: vi.fn(async () => ({ ok: true as const })),
    downloadSkippedFile: vi.fn(async () => dlRes),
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
    getCacheStats: vi.fn(async () => cacheStats),
    getDiagnostics: vi.fn(async () => diag),
    onMirrorStateChange: vi.fn((l) => (listeners.add(l), () => listeners.delete(l))),
  });

  using _b = T.installMockDesktopBridge({ localLauncher: ll, localMirror: lm });
  let palette!: ReturnType<typeof P.useCommandPaletteLocalMirrorItems>;

  function PaletteProbe() {
    palette = P.useCommandPaletteLocalMirrorItems({ activeWorkspace: id });

    return null;
  }

  try {
    const skippedFiles = [
      { relativePath: "assets/video.mp4", sizeBytes: 25 * 1024 * 1024, mtimeMs: 1000 },
      { relativePath: "assets/iso.img", sizeBytes: 150 * 1024 * 1024, mtimeMs: 1000 },
    ];

    await using screen = await render(
      <div>
        <input aria-label="Active composer" />
        <PaletteProbe />
        <P.LocalMirrorConflictPanel {...id} />
        <P.LocalMirrorSafetyValveDialogHost />
        <P.LocalMirrorSkippedFilesControl
          {...id}
          environmentLabel="Prod Box"
          skippedFiles={skippedFiles}
        />
        <S.ProjectLocalMirrorFilterSettings />
        <S.LocalMirrorsSettings />
        <S.CustomOpenProfilesSettings />
      </div>,
      { router: "/settings/local-mirrors" },
    );

    const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
    const vis = (t: string | RegExp) => expect.element(screen.getByText(t)).toBeVisible();

    // 1. L5 hydration guard + conflict banner + diff + resolve
    const input = screen.getByRole("textbox", { name: "Active composer" });
    await userEvent.click(input);

    const c1 = {
      relativePath: "src/shared.ts",
      reason: "divergent-edit" as const,
      localPath: "/c/s.ts",
      conflictDirPath: "/c/.m/1",
    };

    emit(ms({ workspaceRoot: `${root}/`, state: "conflict", conflicts: [c1] }));
    await vis("src/shared.ts");
    resolveHydration(ms({ state: "synced" }));
    await Promise.resolve();
    await vis("src/shared.ts");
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
    const c2 = {
      relativePath: "docs/spec.md",
      reason: "modify-delete-local" as const,
      localPath: "/c/d.md",
      conflictDirPath: "/c/.m/2",
    };

    const br = {
      kind: "local-mass-delete" as const,
      direction: "local-to-remote" as const,
      ancestorFileCount: 100,
      deletedFileCount: 55,
      remainingFileCount: 45,
      ratio: 0.55,
      sampleDeletedPaths: ["a.ts"],
      triggeredAtMs: 1e12,
    };

    emit(ms({ state: "halted", conflicts: [c2], circuitBreaker: br }));
    await vis(/55%/);
    await expect.element(screen.getByRole("button", { name: "Keep Modified" })).toBeVisible();
    await click("Restore from Remote");
    await vi.waitFor(() => expect(lm.abortMassDelete).toHaveBeenCalledWith(id));

    // 3. Safety valve dialog host
    let svP: Promise<LocalMirrorSafetyValveDecision> | undefined;
    await act(
      () =>
        void (svP = requestLocalMirrorSafetyValveDecision({
          ...id,
          environmentLabel: "Prod Box",
          excludedDirectories: [],
          safetyValve: T.MOCK_SAFETY_VALVE,
        })),
    );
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
    await vis(/512 MB/i);
    await vis(/10% of 20\.0 GB/i);

    for (const n of [
      /Automatic eviction/i,
      /Sweep single files/i,
      /Predictive pre-warming/i,
      /Prefer Open over SSH/i,
    ])
      await userEvent.click(screen.getByRole("switch", { name: n }));
    expect(Settings.getClientSettings()).toMatchObject({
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
    await vis("ghostty -e emacs -nw {path}");
    await click("Add profile");
    await userEvent.fill(screen.getByLabelText("Profile name"), "Neovim");
    await userEvent.fill(screen.getByLabelText("Command"), "kitty");
    await click("Save profile");
    await click("Move Neovim up");
    expect(Settings.getClientSettings().customOpenProfiles.map((p) => p.name)).toEqual([
      "Neovim",
      "Emacs",
    ]);
    await click("Delete Emacs");
    expect(Settings.getClientSettings().customOpenProfiles.map((p) => p.name)).toEqual(["Neovim"]);
  } finally {
    clipSpy.mockRestore();
    await Settings.persistClientSettingsPatch({ ...DEFAULT_CLIENT_SETTINGS });
  }
});
