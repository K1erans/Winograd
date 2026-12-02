import { EnvironmentId, type DesktopLocalMirrorWorkspaceStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  conflictActionPair,
  findWorkspaceMirrorStatus,
  formatCircuitBreakerPercent,
  isModifyDeleteConflict,
} from "./LocalMirrorConflictPanel.logic";

describe("LocalMirrorConflictPanel.logic", () => {
  it("matches active workspace mirror ignoring trailing slashes", () => {
    const envId = EnvironmentId.make("env-1");

    const mirrors: readonly DesktopLocalMirrorWorkspaceStatus[] = [
      {
        environmentId: envId,
        workspaceRoot: "/srv/repo/",
        localPath: "/cache/m/env-1/repo",
        state: "conflict",
        syncedFiles: 10,
        skippedLargeFiles: 0,
        conflicts: [],
      },
    ];

    expect(findWorkspaceMirrorStatus(mirrors, envId, "/srv/repo")?.localPath).toBe(
      "/cache/m/env-1/repo",
    );
    expect(findWorkspaceMirrorStatus(mirrors, envId, "/srv/other")).toBeNull();
    expect(findWorkspaceMirrorStatus(mirrors, envId, null)).toBeNull();
  });

  it("maps Modify-vs-Delete vs divergent conflicts to the right action pair", () => {
    expect(isModifyDeleteConflict("modify-delete-local")).toBe(true);
    expect(isModifyDeleteConflict("modify-delete-remote")).toBe(true);
    expect(isModifyDeleteConflict("divergent-edit")).toBe(false);

    expect(conflictActionPair("divergent-edit")).toEqual({
      primary: "keep-local",
      secondary: "keep-remote",
    });
    expect(conflictActionPair("modify-delete-local")).toEqual({
      primary: "keep-modified",
      secondary: "confirm-delete",
    });
    expect(conflictActionPair("modify-delete-remote")).toEqual({
      primary: "keep-modified",
      secondary: "confirm-delete",
    });
  });

  it("formats circuit breaker percentages bounded to 0..100", () => {
    expect(formatCircuitBreakerPercent(0.554)).toBe(55);
    expect(formatCircuitBreakerPercent(1.2)).toBe(100);
    expect(formatCircuitBreakerPercent(-0.1)).toBe(0);
  });
});
