import "~/index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type DesktopLocalMirrorBridge,
  type LocalMirrorFilterOverrides,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import {
  requestLocalMirrorSafetyValveDecision,
  type LocalMirrorSafetyValveDecision,
} from "../../state/localMirrorSafetyValve";
import { ProjectLocalMirrorFilterSettings } from "../settings/ProjectLocalMirrorFilterSettings";
import { LocalMirrorSafetyValveDialogHost } from "./LocalMirrorSafetyValveDialogHost";
import { LocalMirrorSkippedFilesControl } from "./LocalMirrorSkippedFilesControl";

const updateScopedSettingsSpy = vi.hoisted(() => vi.fn());

interface FilterBox {
  value: LocalMirrorFilterOverrides;
}

const currentFilterState = vi.hoisted((): FilterBox => ({
  value: {
    includeGlobs: ["dist/public/**"],
    excludeGlobs: ["datasets/**"],
  },
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  // SAFETY: test stub returns a fixed environment id set matching the mocked settings scope.
  useEnvironmentsWithScope: (() => new Set(["env-1"])) as never,
}));

vi.mock(import("../settings/SettingsScopeContext"), async (importOriginal) => ({
  ...(await importOriginal()),
  // SAFETY: test stub provides the minimal settings scope shape consumed by ProjectLocalMirrorFilterSettings and SettingsRow.
  useOptionalSettingsScope: (() => ({
    scope: {
      kind: "project",
      label: "Winograd",
      environmentIds: ["env-1"],
    },
    target: null,
    targets: [],
    environment: null,
    environments: [{ environmentId: "env-1", label: "Prod Box" }],
    connectedEnvironments: [{ environmentId: "env-1", label: "Prod Box" }],
  })) as never,
}));

vi.mock(import("../settings/useScopedSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  // SAFETY: test stub implements the selector overload of useScopedSettings with fixed server defaults.
  useScopedSettings: (<T = typeof DEFAULT_SERVER_SETTINGS,>(
    selector?: (settings: typeof DEFAULT_SERVER_SETTINGS) => T,
  ) => {
    const merged = {
      ...DEFAULT_SERVER_SETTINGS,
      localMirrorFilter: currentFilterState.value,
    };

    return selector ? selector(merged) : merged;
  }) as never,
  useUpdateScopedSettings: () => updateScopedSettingsSpy,
}));

describe("Local Mirror safety valve, skipped-files popover, and project filter settings UI", () => {
  it("renders heavy directories in LocalMirrorSafetyValveDialogHost and handles Exclude directory & Proceed anyway", async () => {
    await using _screen = await render(<LocalMirrorSafetyValveDialogHost />);

    let decisionPromise: Promise<LocalMirrorSafetyValveDecision> | undefined;
    await act(() => {
      decisionPromise = requestLocalMirrorSafetyValveDecision({
        environmentId: EnvironmentId.make("env-sv-ui"),
        environmentLabel: "Prod Box",
        workspaceRoot: "/srv/heavy",
        excludedDirectories: [],
        safetyValve: {
          exceeded: true,
          totalFiles: 32_000,
          totalBytes: 620 * 1024 * 1024,
          maxFiles: 25_000,
          maxBytes: 500 * 1024 * 1024,
          topDirectories: [
            { path: "datasets", fileCount: 30_000, totalBytes: 580 * 1024 * 1024 },
            { path: "vendor", fileCount: 1_500, totalBytes: 35 * 1024 * 1024 },
          ],
        },
      });
    });

    await expect
      .element(page.getByText("Large workspace detected before Local Mirror sync"))
      .toBeVisible();
    await expect.element(page.getByText("datasets/")).toBeVisible();
    await expect.element(page.getByText("vendor/")).toBeVisible();

    await page.getByRole("button", { name: "Exclude directory" }).first().click();

    const excludeDecision = await decisionPromise!;
    expect(excludeDecision.action).toBe("exclude-directory");

    if (excludeDecision.action === "exclude-directory") {
      expect(excludeDecision.directoryPath).toBe("datasets");
      expect(excludeDecision.nextFilter.excludeGlobs).toContain("datasets/**");
    }

    let proceedPromise: Promise<LocalMirrorSafetyValveDecision> | undefined;
    await act(() => {
      proceedPromise = requestLocalMirrorSafetyValveDecision({
        environmentId: EnvironmentId.make("env-sv-ui"),
        environmentLabel: "Prod Box",
        workspaceRoot: "/srv/heavy",
        excludedDirectories: ["datasets"],
        safetyValve: {
          exceeded: true,
          totalFiles: 26_000,
          totalBytes: 510 * 1024 * 1024,
          maxFiles: 25_000,
          maxBytes: 500 * 1024 * 1024,
          topDirectories: [{ path: "vendor", fileCount: 25_500, totalBytes: 500 * 1024 * 1024 }],
        },
      });
    });

    await page.getByRole("button", { name: "Proceed anyway" }).click();
    expect(await proceedPromise!).toEqual({ action: "proceed" });
  });

  it("lists skipped >10 MB files in LocalMirrorSkippedFilesControl and triggers on-demand download", async () => {
    const downloadSkippedFile = vi.fn(async () => ({
      ok: true as const,
      localPath: "/cache/m/prod/repo/assets/video.mp4",
      sha256: "a".repeat(64),
      executable: false,
      sizeBytes: 25 * 1024 * 1024,
      reusedWorkspaceMirror: true,
    }));

    const localMirrorBridge: DesktopLocalMirrorBridge = {
      materializeFile: vi.fn(),
      downloadSkippedFile,
      closeFile: vi.fn(),
      listStatus: vi.fn(async () => []),
      openWorkspace: vi.fn(),
      stopMirror: vi.fn(),
      getMirrorState: vi.fn(async () => null),
      listMirrors: vi.fn(async () => []),
      onAccessRequest: vi.fn(() => () => undefined),
      resolveAccess: vi.fn(async () => undefined),
      onStatusChange: vi.fn(() => () => undefined),
      onMirrorStateChange: vi.fn(() => () => undefined),
    };

    const previousBridge = window.desktopBridge;

    // SAFETY: test overrides only the localMirror namespace of DesktopBridge and restores it in finally.
    window.desktopBridge = {
      ...previousBridge,
      localMirror: localMirrorBridge,
    } as NonNullable<typeof window.desktopBridge>;

    try {
      await using screen = await render(
        <LocalMirrorSkippedFilesControl
          environmentId={EnvironmentId.make("env-skip-ui")}
          environmentLabel="Prod Box"
          workspaceRoot="/srv/repo"
          skippedFiles={[
            { relativePath: "assets/video.mp4", sizeBytes: 25 * 1024 * 1024, mtimeMs: 1000 },
            { relativePath: "assets/iso.img", sizeBytes: 150 * 1024 * 1024, mtimeMs: 1000 },
          ]}
        />,
      );

      await screen.getByRole("button", { name: "2 large files skipped" }).click();

      await expect.element(page.getByText("assets/video.mp4")).toBeVisible();
      await expect.element(page.getByText("assets/iso.img")).toBeVisible();
      await expect.element(page.getByText("150.0 MB · Over 100 MB limit")).toBeVisible();

      const downloadButtons = page.getByRole("button", { name: "Download" });
      await expect.element(downloadButtons.nth(1)).toBeDisabled();
      await downloadButtons.nth(0).click();

      expect(downloadSkippedFile).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("env-skip-ui"),
        environmentLabel: "Prod Box",
        workspaceRoot: "/srv/repo",
        relativePath: "assets/video.mp4",
      });
    } finally {
      if (previousBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previousBridge;
      }
    }
  });

  it("edits per-project includeGlobs and excludeGlobs in ProjectLocalMirrorFilterSettings", async () => {
    updateScopedSettingsSpy.mockReset();
    currentFilterState.value = {
      includeGlobs: ["dist/public/**"],
      excludeGlobs: ["datasets/**"],
    };

    await using screen = await render(<ProjectLocalMirrorFilterSettings />);

    await expect.element(screen.getByText("dist/public/**")).toBeVisible();
    await expect.element(screen.getByText("datasets/**")).toBeVisible();

    const excludeInput = screen.getByRole("textbox", { name: "Local Mirror exclude globs" });
    await excludeInput.fill("*.parquet");
    await screen.getByRole("button", { name: "Add" }).nth(1).click();

    expect(updateScopedSettingsSpy).toHaveBeenCalledWith({
      localMirrorFilter: {
        includeGlobs: ["dist/public/**"],
        excludeGlobs: ["datasets/**", "*.parquet"],
      },
    });

    await screen.getByRole("button", { name: "Remove dist/public/**" }).click();

    expect(updateScopedSettingsSpy).toHaveBeenCalledWith({
      localMirrorFilter: {
        includeGlobs: [],
        excludeGlobs: ["datasets/**"],
      },
    });
  });
});
