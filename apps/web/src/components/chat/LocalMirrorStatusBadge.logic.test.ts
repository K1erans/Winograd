import {
  EnvironmentId,
  type DesktopLocalMirrorFileStatus,
  type DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveLocalMirrorStatusIndicator,
  resolveActiveLocalMirrorStatus,
} from "./LocalMirrorStatusBadge.logic";

const ENV_ID = EnvironmentId.make("env-ui");
const WORKSPACE_ROOT = "/srv/repo";

function makeMirror(
  overrides: Partial<DesktopLocalMirrorWorkspaceStatus> = {},
): DesktopLocalMirrorWorkspaceStatus {
  return {
    environmentId: ENV_ID,
    workspaceRoot: WORKSPACE_ROOT,
    localPath: "/cache/m/env/repo",
    state: "synced",
    syncedFiles: 10,
    skippedLargeFiles: 0,
    conflicts: [],
    readOnly: false,
    pendingLocalChanges: 0,
    ...overrides,
  };
}

function makeFileStatus(
  overrides: Partial<DesktopLocalMirrorFileStatus> = {},
): DesktopLocalMirrorFileStatus {
  return {
    environmentId: ENV_ID,
    workspaceRoot: WORKSPACE_ROOT,
    relativePath: "src/index.ts",
    localPath: "/cache/f/env/repo/src/index.ts",
    state: "synced",
    ancestorSha256: "a".repeat(64),
    readOnly: false,
    pendingLocalChanges: 0,
    ...overrides,
  };
}

describe("LocalMirrorStatusBadge.logic", () => {
  it("returns null when no mirror is active and returns synced when a writable mirror is synced", () => {
    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: null,
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toBeNull();

    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror(),
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toEqual({
      kind: "synced",
      syncedFiles: 10,
    });
  });

  it("shows syncing progress, paused, conflict count, halted, and error indicators with proper priority", () => {
    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror({ state: "syncing", syncedFiles: 24, totalFiles: 100 }),
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toEqual({
      kind: "syncing",
      syncedFiles: 24,
      totalFiles: 100,
    });

    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror({ state: "paused" }),
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toEqual({
      kind: "paused",
    });

    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror({
          state: "conflict",
          conflicts: [
            {
              relativePath: "src/a.ts",
              reason: "divergent-edit",
              localPath: "/cache/m/env/repo/src/a.ts",
              conflictDirPath: "/cache/.meta/conflicts/1",
            },
            {
              relativePath: "src/b.ts",
              reason: "modify-delete-local",
              localPath: "/cache/m/env/repo/src/b.ts",
              conflictDirPath: "/cache/.meta/conflicts/2",
            },
          ],
        }),
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toEqual({
      kind: "conflict",
      conflictCount: 2,
    });

    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror({ state: "halted" }),
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toEqual({
      kind: "halted",
    });

    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror({ state: "error", lastError: "HTTP 502" }),
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toEqual({
      kind: "error",
      message: "HTTP 502",
    });
  });

  it("shows read-only indicator when mirror is readOnly or session lacks filesystem:write", () => {
    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror({ readOnly: true, pendingLocalChanges: 2 }),
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toEqual({
      kind: "read-only",
      pendingLocalChanges: 2,
    });

    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror({ readOnly: false }),
        fileStatus: null,
        writeScopeDenied: true,
      }),
    ).toEqual({
      kind: "read-only",
      pendingLocalChanges: 0,
    });
  });

  it("shows disconnected-pending when offline with local edits and plain disconnected when clean", () => {
    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror({ state: "disconnected", pendingLocalChanges: 3 }),
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toEqual({
      kind: "disconnected-pending",
      pendingLocalChanges: 3,
    });

    expect(
      deriveLocalMirrorStatusIndicator({
        mirror: makeMirror({ state: "disconnected", pendingLocalChanges: 0 }),
        fileStatus: null,
        writeScopeDenied: false,
      }),
    ).toEqual({
      kind: "disconnected",
      pendingLocalChanges: 0,
    });
  });

  it("resolves workspace mirrors and single-file statuses by environmentId and path", () => {
    const mirror = makeMirror();
    const fileStatus = makeFileStatus();

    const matchedWorkspace = resolveActiveLocalMirrorStatus({
      environmentId: ENV_ID,
      targetPath: WORKSPACE_ROOT,
      workspaceRoot: WORKSPACE_ROOT,
      isFile: false,
      mirrors: [mirror],
      files: [fileStatus],
    });

    expect(matchedWorkspace.mirror).toBe(mirror);
    expect(matchedWorkspace.fileStatus).toBeNull();

    const matchedFile = resolveActiveLocalMirrorStatus({
      environmentId: ENV_ID,
      targetPath: `${WORKSPACE_ROOT}/src/index.ts`,
      workspaceRoot: WORKSPACE_ROOT,
      isFile: true,
      mirrors: [],
      files: [fileStatus],
    });

    expect(matchedFile.mirror).toBeNull();
    expect(matchedFile.fileStatus).toBe(fileStatus);
  });
});
