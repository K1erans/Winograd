import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopLocalLauncherBridge,
  DesktopLocalMirrorBridge,
  DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts/ipc";
import { vi } from "vite-plus/test";

const ok = () => vi.fn(async () => ({ ok: true as const }));
const noop = () => vi.fn(async () => undefined);
const sub = () => vi.fn(() => () => undefined);

export const makeMockLocalLauncher = (
  ov: Partial<DesktopLocalLauncherBridge> = {},
): DesktopLocalLauncherBridge => ({
  probeEditors: vi.fn(async () => ["vscode", "cursor", "file-manager"] as const),
  openPath: ok(),
  openProfile: ok(),
  copyPath: ok(),
  openInTerminal: ok(),
  ...ov,
});

export const makeMockLocalMirror = (
  ov: Partial<DesktopLocalMirrorBridge> = {},
): DesktopLocalMirrorBridge => ({
  materializeFile: vi.fn(async () => ({
    ok: true as const,
    localPath: "/cache/winograd/f/box-1234/repo-abcd/src/app.ts",
    sha256: "a".repeat(64),
    executable: false,
    sizeBytes: 42,
  })),
  closeFile: noop(),
  listStatus: vi.fn(async () => []),
  openWorkspace: vi.fn(async () => ({
    ok: true as const,
    localPath: "/cache/winograd/m/box-1234/repo-abcd",
    syncedFiles: 42,
    skippedLargeFiles: 0,
    conflictCount: 0,
  })),
  stopMirror: noop(),
  getMirrorState: vi.fn(async () => null),
  listMirrors: vi.fn(async () => []),
  onAccessRequest: sub(),
  resolveAccess: noop(),
  onStatusChange: sub(),
  onMirrorStateChange: sub(),
  ...ov,
});

export const makeMirrorStatus = (
  ov: Partial<DesktopLocalMirrorWorkspaceStatus> = {},
): DesktopLocalMirrorWorkspaceStatus => ({
  environmentId: EnvironmentId.make("env-1"),
  workspaceRoot: "/srv/repo",
  localPath: "/cache/m/env-1/repo",
  state: "synced",
  syncedFiles: 10,
  skippedLargeFiles: 0,
  conflicts: [],
  readOnly: false,
  pendingLocalChanges: 0,
  ...ov,
});

export const MOCK_SAFETY_VALVE = {
  exceeded: true,
  totalFiles: 32_000,
  totalBytes: 620e6,
  maxFiles: 25_000,
  maxBytes: 500e6,
  topDirectories: [{ path: "datasets", fileCount: 30_000, totalBytes: 580e6 }],
};

export function installMockDesktopBridge(bridge: {
  readonly localLauncher?: DesktopLocalLauncherBridge | undefined;
  readonly localMirror?: DesktopLocalMirrorBridge | undefined;
}) {
  const prev = window.desktopBridge;
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: {
      getClientSettings: async () => null,
      setClientSettings: async () => undefined,
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
      ...prev,
      ...bridge,
    },
  });

  return {
    [Symbol.dispose]: () =>
      Object.defineProperty(window, "desktopBridge", { configurable: true, value: prev }),
  };
}
