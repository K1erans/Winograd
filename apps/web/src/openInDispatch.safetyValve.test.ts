import {
  EnvironmentId,
  type DesktopLocalLauncherBridge,
  type DesktopLocalMirrorBridge,
  type DesktopLocalMirrorOpenWorkspaceInput,
  type LocalMirrorSafetyValveSummary,
} from "@t3tools/contracts";
import { Predicate } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";

import { executeOpenInDispatch } from "./openInDispatch";
import type { RemoteOpenResolution } from "./remoteOpen";

const REMOTE_ENV = EnvironmentId.make("env-remote-sv");

const REMOTE_UNAVAILABLE: RemoteOpenResolution = {
  isResolved: true,
  state: { mode: "remote-unavailable" },
  serverSupportsLocalMirror: true,
  environmentLabel: "Prod Box",
};

const HEAVY_VALVE: LocalMirrorSafetyValveSummary = {
  exceeded: true,
  totalFiles: 30_000,
  totalBytes: 650 * 1024 * 1024,
  maxFiles: 25_000,
  maxBytes: 500 * 1024 * 1024,
  topDirectories: [{ path: "datasets", fileCount: 28_000, totalBytes: 600 * 1024 * 1024 }],
};

function createStubLauncher(): DesktopLocalLauncherBridge {
  return {
    probeEditors: vi.fn(async () => ["vscode" as const]),
    openPath: vi.fn(async () => ({ ok: true as const })),
    openProfile: vi.fn(async () => ({ ok: true as const })),
    copyPath: vi.fn(async () => ({ ok: true as const })),
    openInTerminal: vi.fn(async () => ({ ok: true as const })),
  };
}

function createStubMirror(
  openWorkspace: (
    input: DesktopLocalMirrorOpenWorkspaceInput,
  ) => ReturnType<DesktopLocalMirrorBridge["openWorkspace"]>,
): DesktopLocalMirrorBridge {
  return {
    materializeFile: vi.fn(async () => ({
      ok: false as const,
      code: "not-found" as const,
      message: "not-found",
    })),
    closeFile: vi.fn(async () => undefined),
    listStatus: vi.fn(async () => []),
    openWorkspace,
    stopMirror: vi.fn(async () => undefined),
    getMirrorState: vi.fn(async () => null),
    listMirrors: vi.fn(async () => []),
    onAccessRequest: vi.fn(() => () => undefined),
    resolveAccess: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onMirrorStateChange: vi.fn(() => () => undefined),
  };
}

describe("executeOpenInDispatch heavy-workspace safety valve flow", () => {
  it("retries openWorkspace with filterOverrides when user excludes a directory and opens the editor", async () => {
    const calls: DesktopLocalMirrorOpenWorkspaceInput[] = [];
    const launcher = createStubLauncher();

    const mirror = createStubMirror(async (input) => {
      calls.push(input);

      if (input.filterOverrides?.excludeGlobs.includes("datasets/**")) {
        return {
          ok: true,
          localPath: "/cache/m/prod/repo",
          syncedFiles: 120,
          skippedLargeFiles: 0,
          conflictCount: 0,
        };
      }

      return {
        ok: false,
        code: "safety-valve-exceeded",
        message: "Workspace exceeds safety valve",
        safetyValve: HEAVY_VALVE,
      };
    });

    const result = await executeOpenInDispatch(
      {
        action: "open-editor",
        targetPath: "/srv/repo",
        editor: "vscode",
      },
      {
        environmentId: REMOTE_ENV,
        environmentLabel: "Prod Box",
        remoteOpen: REMOTE_UNAVAILABLE,
        checkHostScope: () => true,
        checkReadRemoteFilesScope: () => true,
        serverSupportsLocalMirror: true,
        openInServerEditor: vi.fn(),
        openRemoteUrl: vi.fn(async () => false),
        desktopLocalLauncher: launcher,
        desktopLocalMirror: mirror,
        onSafetyValveExceeded: async () => ({
          action: "exclude-directory",
          directoryPath: "datasets",
          nextFilter: { includeGlobs: [], excludeGlobs: ["datasets/**"] },
        }),
      },
    );

    expect(Predicate.isTagged(result, "Success")).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.filterOverrides?.excludeGlobs).toEqual(["datasets/**"]);
    expect(launcher.openPath).toHaveBeenCalledWith({
      path: "/cache/m/prod/repo",
      editor: "vscode",
    });
  });

  it("retries with proceedDespiteSafetyValve when user chooses Proceed anyway", async () => {
    const calls: DesktopLocalMirrorOpenWorkspaceInput[] = [];
    const launcher = createStubLauncher();

    const mirror = createStubMirror(async (input) => {
      calls.push(input);

      if (input.proceedDespiteSafetyValve === true) {
        return {
          ok: true,
          localPath: "/cache/m/prod/repo",
          syncedFiles: 30_000,
          skippedLargeFiles: 0,
          conflictCount: 0,
        };
      }

      return {
        ok: false,
        code: "safety-valve-exceeded",
        message: "Workspace exceeds safety valve",
        safetyValve: HEAVY_VALVE,
      };
    });

    const result = await executeOpenInDispatch(
      {
        action: "open-editor",
        targetPath: "/srv/repo",
        editor: "vscode",
      },
      {
        environmentId: REMOTE_ENV,
        environmentLabel: "Prod Box",
        remoteOpen: REMOTE_UNAVAILABLE,
        checkHostScope: () => true,
        checkReadRemoteFilesScope: () => true,
        serverSupportsLocalMirror: true,
        openInServerEditor: vi.fn(),
        openRemoteUrl: vi.fn(async () => false),
        desktopLocalLauncher: launcher,
        desktopLocalMirror: mirror,
        onSafetyValveExceeded: async () => ({ action: "proceed" }),
      },
    );

    expect(Predicate.isTagged(result, "Success")).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.proceedDespiteSafetyValve).toBe(true);
    expect(launcher.openPath).toHaveBeenCalledOnce();
  });

  it("aborts cleanly without opening the editor when user cancels the safety valve dialog", async () => {
    const launcher = createStubLauncher();

    const mirror = createStubMirror(async () => ({
      ok: false,
      code: "safety-valve-exceeded",
      message: "Workspace exceeds safety valve",
      safetyValve: HEAVY_VALVE,
    }));

    const result = await executeOpenInDispatch(
      {
        action: "open-editor",
        targetPath: "/srv/repo",
        editor: "vscode",
      },
      {
        environmentId: REMOTE_ENV,
        environmentLabel: "Prod Box",
        remoteOpen: REMOTE_UNAVAILABLE,
        checkHostScope: () => true,
        checkReadRemoteFilesScope: () => true,
        serverSupportsLocalMirror: true,
        openInServerEditor: vi.fn(),
        openRemoteUrl: vi.fn(async () => false),
        desktopLocalLauncher: launcher,
        desktopLocalMirror: mirror,
        onSafetyValveExceeded: async () => ({ action: "cancel" }),
      },
    );

    expect(Predicate.isTagged(result, "Failure")).toBe(true);
    expect(launcher.openPath).not.toHaveBeenCalled();
  });
});
