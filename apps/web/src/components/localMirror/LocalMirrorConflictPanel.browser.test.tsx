import {
  EnvironmentId,
  type DesktopLocalMirrorBridge,
  type DesktopLocalMirrorConflictDiffResult,
  type DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { LocalMirrorConflictPanel } from "./LocalMirrorConflictPanel";

function installMockLocalMirrorBridge(initialStatus: DesktopLocalMirrorWorkspaceStatus | null) {
  const listeners = new Set<(mirrors: readonly DesktopLocalMirrorWorkspaceStatus[]) => void>();
  let currentStatus = initialStatus;

  const resolveConflict = vi.fn(async () => {
    if (currentStatus) {
      currentStatus = { ...currentStatus, state: "synced", conflicts: [] };

      for (const listener of listeners) listener([currentStatus]);
    }

    return {
      ok: true as const,
      relativePath: "src/shared.ts",
      resolvedAction: "keep-local" as const,
    };
  });

  const getConflictDiff = vi.fn(async (): Promise<DesktopLocalMirrorConflictDiffResult> => ({
    ok: true,
    relativePath: "src/shared.ts",
    reason: "divergent-edit",
    localExists: true,
    remoteExists: true,
    ancestorExists: true,
    isBinary: false,
    localContent: "export const v = 1; // local\n",
    remoteContent: "export const v = 2; // remote\n",
    ancestorContent: "export const v = 0;\n",
    unifiedDiff:
      "--- remote/src/shared.ts\n+++ local/src/shared.ts\n@@ -1,1 +1,1 @@\n-export const v = 2; // remote\n+export const v = 1; // local\n",
    localSha256: "a".repeat(64),
    remoteSha256: "b".repeat(64),
    ancestorSha256: "c".repeat(64),
  }));

  const confirmMassDelete = vi.fn(async () => {
    if (currentStatus) {
      currentStatus = { ...currentStatus, state: "synced", circuitBreaker: null };

      for (const listener of listeners) listener([currentStatus]);
    }

    return { ok: true as const };
  });

  const abortMassDelete = vi.fn(async () => {
    if (currentStatus) {
      currentStatus = { ...currentStatus, state: "synced", circuitBreaker: null };

      for (const listener of listeners) listener([currentStatus]);
    }

    return { ok: true as const };
  });

  const localMirror: DesktopLocalMirrorBridge = {
    materializeFile: vi.fn(),
    closeFile: vi.fn(),
    listStatus: vi.fn(async () => []),
    openWorkspace: vi.fn(),
    stopMirror: vi.fn(),
    getMirrorState: vi.fn(async () => currentStatus),
    listMirrors: vi.fn(async () => (currentStatus ? [currentStatus] : [])),
    listConflicts: vi.fn(async () => currentStatus?.conflicts ?? []),
    getConflictDiff,
    resolveConflict,
    confirmMassDelete,
    abortMassDelete,
    onAccessRequest: vi.fn(() => () => {}),
    resolveAccess: vi.fn(),
    onStatusChange: vi.fn(() => () => {}),
    onMirrorStateChange: vi.fn((listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    }),
  };

  const previous = window.desktopBridge;
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: { ...previous, localMirror },
  });

  return {
    localMirror,
    resolveConflict,
    getConflictDiff,
    confirmMassDelete,
    abortMassDelete,
    emit(next: DesktopLocalMirrorWorkspaceStatus) {
      currentStatus = next;

      for (const listener of listeners) listener([next]);
    },
    [Symbol.dispose]() {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: previous,
      });
    },
  };
}

it("renders divergent conflicts passively, opens out-of-tree diff dialog, and resolves via Keep Local without stealing focus from active input", async () => {
  const envId = EnvironmentId.make("env-ui-1");
  const workspaceRoot = "/srv/repo-ui";

  using mock = installMockLocalMirrorBridge({
    environmentId: envId,
    workspaceRoot,
    localPath: "/cache/m/env-ui-1/repo-ui",
    state: "conflict",
    syncedFiles: 5,
    skippedLargeFiles: 0,
    conflicts: [
      {
        relativePath: "src/shared.ts",
        reason: "divergent-edit",
        localPath: "/cache/m/env-ui-1/repo-ui/src/shared.ts",
        conflictDirPath: "/cache/.meta/conflicts/abc/123",
      },
    ],
    circuitBreaker: null,
  });

  await using screen = await render(
    <div>
      <input aria-label="Active composer" />
      <LocalMirrorConflictPanel environmentId={envId} workspaceRoot={workspaceRoot} />
    </div>,
    // Purely renders the standalone banner + dialog without route dependencies.
    { router: false },
  );

  // Focus active composer input and verify conflict banner remains strictly passive (never steals focus)
  const composerInput = screen.getByRole("textbox", { name: "Active composer" });
  await userEvent.click(composerInput);
  await expect.element(screen.getByText("src/shared.ts")).toBeVisible();
  expect(document.activeElement).toBe(composerInput.element());

  // Open View Diff dialog -> fetches out-of-tree unified diff from .meta/conflicts/
  await userEvent.click(screen.getByRole("button", { name: "View Diff" }));
  await expect.element(page.getByText("-export const v = 2; // remote")).toBeVisible();
  await expect.element(page.getByText("+export const v = 1; // local")).toBeVisible();
  expect(mock.getConflictDiff).toHaveBeenCalledWith({
    environmentId: envId,
    workspaceRoot,
    relativePath: "src/shared.ts",
  });

  // Resolve via Keep Local right from the diff dialog
  await userEvent.click(page.getByRole("button", { name: "Keep Local" }).first());
  await vi.waitFor(() => {
    expect(mock.resolveConflict).toHaveBeenCalledWith({
      environmentId: envId,
      workspaceRoot,
      relativePath: "src/shared.ts",
      action: "keep-local",
    });
  });

  await expect.element(screen.getByText("src/shared.ts")).not.toBeInTheDocument();
});

it("renders Modify-vs-Delete actions (Keep Modified / Confirm Delete) and circuit breaker actions", async () => {
  const envId = EnvironmentId.make("env-ui-2");
  const workspaceRoot = "/srv/repo-ui-2";

  using mock = installMockLocalMirrorBridge({
    environmentId: envId,
    workspaceRoot,
    localPath: "/cache/m/env-ui-2/repo-ui-2",
    state: "halted",
    syncedFiles: 100,
    skippedLargeFiles: 0,
    conflicts: [
      {
        relativePath: "docs/spec.md",
        reason: "modify-delete-local",
        localPath: "/cache/m/env-ui-2/repo-ui-2/docs/spec.md",
        conflictDirPath: "/cache/.meta/conflicts/def/456",
      },
    ],
    circuitBreaker: {
      kind: "local-mass-delete",
      direction: "local-to-remote",
      ancestorFileCount: 100,
      deletedFileCount: 55,
      remainingFileCount: 45,
      ratio: 0.55,
      sampleDeletedPaths: ["a.ts", "b.ts"],
      triggeredAtMs: 1_700_000_000_000,
    },
  });

  await using screen = await render(
    <LocalMirrorConflictPanel environmentId={envId} workspaceRoot={workspaceRoot} />,
    // Purely renders the standalone banner + dialog without route dependencies.
    { router: false },
  );

  await expect.element(screen.getByText("docs/spec.md")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Keep Modified" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Confirm Delete" }).first())
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Restore from Remote" })).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Restore from Remote" }));
  await vi.waitFor(() => {
    expect(mock.abortMassDelete).toHaveBeenCalledWith({
      environmentId: envId,
      workspaceRoot,
    });
  });

  await userEvent.click(screen.getByRole("button", { name: "Keep Modified" }));
  await vi.waitFor(() => {
    expect(mock.resolveConflict).toHaveBeenCalledWith({
      environmentId: envId,
      workspaceRoot,
      relativePath: "docs/spec.md",
      action: "keep-modified",
    });
  });
});
