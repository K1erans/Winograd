import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  type DesktopLocalLauncherBridge,
  type DesktopLocalMirrorBridge,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import type * as Types from "effect/Types";
import { AsyncResult } from "effect/reactivity";
import { Predicate } from "effect";
import { assert, describe, expect, it, vi } from "vite-plus/test";

import {
  executeOpenInDispatch,
  OpenInDispatchFailedError,
  OpenInDispatchUnavailableError,
  OpenInEnvironmentRequiredError,
  resolveAvailableCustomOpenProfiles,
  resolveOpenInAvailableEditors,
  resolveOpenInDispatchMode,
  type OpenInDispatchExecutor,
} from "./openInDispatch";
import type { RemoteOpenResolution } from "./remoteOpen";

const envId = EnvironmentId.make("environment-1");

const LOCAL_RESOLVED: RemoteOpenResolution = { state: { mode: "local-exec" }, isResolved: true };
const UNRESOLVED: RemoteOpenResolution = { state: { mode: "local-exec" }, isResolved: false };

const REMOTE_SSH_RESOLVED: RemoteOpenResolution = {
  state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "dev" } },
  isResolved: true,
};

const REMOTE_UNAVAILABLE: RemoteOpenResolution = {
  state: { mode: "remote-unavailable" },
  isResolved: true,
};

describe("resolveOpenInDispatchMode", () => {
  it("selects local-exec, remote-ssh, desktop-local, and unavailable modes consistently", () => {
    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: LOCAL_RESOLVED,
        canOperateHost: true,
      }),
    ).toEqual({ kind: "local-exec" });

    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: LOCAL_RESOLVED,
        canOperateHost: false,
      }),
    ).toEqual({ kind: "unavailable", reason: "unauthorized" });

    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: REMOTE_SSH_RESOLVED,
        canOperateHost: false,
      }),
    ).toEqual({
      kind: "remote-ssh",
      host: { kind: "ssh-alias", host: "box", username: "dev" },
    });

    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: REMOTE_UNAVAILABLE,
        canOperateHost: true,
      }),
    ).toEqual({ kind: "unavailable", reason: "no-route" });

    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: UNRESOLVED,
        canOperateHost: true,
      }),
    ).toEqual({ kind: "unavailable", reason: "unresolved" });

    expect(
      resolveOpenInDispatchMode({
        environmentId: null,
        remoteOpen: LOCAL_RESOLVED,
        canOperateHost: true,
      }),
    ).toEqual({ kind: "unavailable", reason: "no-environment" });

    expect(
      resolveOpenInDispatchMode({
        environmentId: null,
        remoteOpen: REMOTE_UNAVAILABLE,
        canOperateHost: false,
        transport: "desktop-local",
        hasDesktopLocalLauncher: true,
      }),
    ).toEqual({ kind: "desktop-local" });

    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: LOCAL_RESOLVED,
        canOperateHost: true,
        transport: "remote-ssh",
      }),
    ).toEqual({ kind: "unavailable", reason: "no-route" });
  });
});

describe("resolveOpenInAvailableEditors", () => {
  it("picks the matching editor list for each dispatch mode", () => {
    expect(
      resolveOpenInAvailableEditors({
        mode: { kind: "local-exec" },
        serverAvailableEditors: ["cursor", "file-manager"],
        remoteCapableEditors: ["vscode"],
        desktopLocalEditors: ["zed", "file-manager"],
      }),
    ).toEqual(["cursor", "file-manager"]);

    expect(
      resolveOpenInAvailableEditors({
        mode: { kind: "remote-ssh", host: { kind: "ssh-alias", host: "box" } },
        serverAvailableEditors: ["cursor", "file-manager"],
        remoteCapableEditors: ["vscode"],
      }),
    ).toEqual(["vscode"]);

    expect(
      resolveOpenInAvailableEditors({
        mode: { kind: "desktop-local" },
        serverAvailableEditors: ["cursor"],
        remoteCapableEditors: ["vscode"],
        desktopLocalEditors: ["zed", "file-manager"],
      }),
    ).toEqual(["zed", "file-manager"]);

    expect(
      resolveOpenInAvailableEditors({
        mode: { kind: "unavailable", reason: "unauthorized" },
        serverAvailableEditors: ["cursor"],
        remoteCapableEditors: ["vscode"],
        includeWhenUnauthorized: true,
      }),
    ).toEqual(["cursor"]);

    expect(
      resolveOpenInAvailableEditors({
        mode: { kind: "unavailable", reason: "no-route" },
        serverAvailableEditors: ["cursor"],
        remoteCapableEditors: ["vscode"],
      }),
    ).toEqual([]);
  });
});

describe("executeOpenInDispatch", () => {
  const makeExecutor = (
    overrides: {
      readonly environmentId?: EnvironmentId | null;
      readonly environmentLabel?: string | null;
      readonly remoteOpen?: RemoteOpenResolution;
      readonly checkHostScope?: (id: EnvironmentId) => boolean;
      readonly canReadRemoteFiles?: boolean;
      readonly serverSupportsLocalMirror?: boolean;
      readonly desktopLocalLauncher?: DesktopLocalLauncherBridge;
      readonly desktopLocalMirror?: DesktopLocalMirrorBridge;
    } = {},
  ) => {
    const openInServerEditor = vi.fn(async () => AsyncResult.success(undefined));
    const openRemoteUrl = vi.fn(async () => true);

    const executor: Types.Mutable<OpenInDispatchExecutor<never>> = {
      environmentId: "environmentId" in overrides ? (overrides.environmentId ?? null) : envId,
      remoteOpen: overrides.remoteOpen ?? LOCAL_RESOLVED,
      checkHostScope: overrides.checkHostScope ?? (() => true),
      openInServerEditor,
      openRemoteUrl,
    };

    if (overrides.environmentLabel !== undefined) {
      executor.environmentLabel = overrides.environmentLabel;
    }

    if (overrides.canReadRemoteFiles !== undefined) {
      executor.checkReadRemoteFilesScope = () => overrides.canReadRemoteFiles!;
    }

    if (overrides.serverSupportsLocalMirror !== undefined) {
      executor.serverSupportsLocalMirror = overrides.serverSupportsLocalMirror;
    }

    if (overrides.desktopLocalLauncher !== undefined) {
      executor.desktopLocalLauncher = overrides.desktopLocalLauncher;
    }

    if (overrides.desktopLocalMirror !== undefined) {
      executor.desktopLocalMirror = overrides.desktopLocalMirror;
    }

    return {
      openInServerEditor,
      openRemoteUrl,
      executor,
    };
  };

  it("dispatches local-exec with file:// position decoding and execution-time scope enforcement", async () => {
    let allowed = true;

    const { executor, openInServerEditor } = makeExecutor({
      checkHostScope: () => allowed,
    });

    const ok = await executeOpenInDispatch(
      {
        action: "open-editor",
        targetPath: "file:///work/read%20me.md#L12C4",
        editor: "vscode",
        projectRoot: "/work",
      },
      executor,
    );

    assert(AsyncResult.isSuccess(ok));
    expect(ok.value).toBe("local-exec");
    expect(openInServerEditor).toHaveBeenCalledExactlyOnceWith({
      environmentId: envId,
      input: {
        cwd: "/work/read me.md",
        editor: "vscode",
        position: { line: 12, column: 4 },
        projectRoot: "/work",
      },
    });

    allowed = false;
    openInServerEditor.mockClear();

    const denied = await executeOpenInDispatch(
      { action: "open-editor", targetPath: "/work/a.ts", editor: "vscode" },
      executor,
    );

    assert(Predicate.isTagged(denied, "Failure"));
    const error = Cause.squash(denied.cause);
    expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
    expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
    expect(openInServerEditor).not.toHaveBeenCalled();
  });

  it("dispatches remote-ssh via buildRemoteOpenUrl without calling server openInEditor", async () => {
    const { executor, openInServerEditor, openRemoteUrl } = makeExecutor({
      remoteOpen: REMOTE_SSH_RESOLVED,
      checkHostScope: () => false,
    });

    const opened = await executeOpenInDispatch(
      {
        action: "open-editor",
        targetPath: "/work/project/src/index.ts",
        editor: "vscode",
        isFile: true,
      },
      executor,
    );

    assert(AsyncResult.isSuccess(opened));
    expect(opened.value).toBe("remote-ssh");
    expect(openInServerEditor).not.toHaveBeenCalled();
    expect(openRemoteUrl).toHaveBeenCalledExactlyOnceWith(
      "vscode://vscode-remote/ssh-remote+dev%40box/work/project/src/index.ts:1:1",
    );

    openRemoteUrl.mockResolvedValueOnce(false);

    const refused = await executeOpenInDispatch(
      { action: "open-editor", targetPath: "/work/project", editor: "vscode" },
      executor,
    );

    assert(Predicate.isTagged(refused, "Failure"));
    expect(Cause.squash(refused.cause)).toBeInstanceOf(OpenInDispatchFailedError);
  });

  it("dispatches desktop-local openPath, openProfile, openInTerminal, and copyPath via DesktopLocalLauncherBridge", async () => {
    const desktopLocalLauncher: DesktopLocalLauncherBridge = {
      probeEditors: vi.fn(async () => ["vscode", "file-manager"] as const),
      openPath: vi.fn(async () => ({ ok: true as const })),
      openProfile: vi.fn(async () => ({ ok: true as const })),
      copyPath: vi.fn(async () => ({ ok: true as const })),
      openInTerminal: vi.fn(async () => ({ ok: true as const })),
    };

    const { executor, openInServerEditor } = makeExecutor({
      environmentId: null,
      remoteOpen: REMOTE_UNAVAILABLE,
      desktopLocalLauncher,
    });

    const opened = await executeOpenInDispatch(
      {
        action: "open-editor",
        targetPath: "/Users/me/Caches/Winograd/m/repo/file.ts",
        editor: "cursor",
        reveal: false,
        transport: "desktop-local",
      },
      executor,
    );

    const profiled = await executeOpenInDispatch(
      {
        action: "open-profile",
        targetPath: "file:///Users/me/Caches/Winograd/f/repo/foo%24(evil).ts",
        profileId: "emacs",
        isFile: true,
      },
      executor,
    );

    const term = await executeOpenInDispatch(
      { action: "open-terminal", targetPath: "/Users/me/Caches/Winograd/m/repo" },
      executor,
    );

    const copied = await executeOpenInDispatch(
      { action: "copy-local-path", targetPath: "/Users/me/Caches/Winograd/m/repo/file.ts" },
      executor,
    );

    assert(AsyncResult.isSuccess(opened));
    assert(AsyncResult.isSuccess(profiled));
    assert(AsyncResult.isSuccess(term));
    assert(AsyncResult.isSuccess(copied));
    expect(openInServerEditor).not.toHaveBeenCalled();
    expect(desktopLocalLauncher.openPath).toHaveBeenCalledExactlyOnceWith({
      path: "/Users/me/Caches/Winograd/m/repo/file.ts",
      editor: "cursor",
    });
    expect(desktopLocalLauncher.openProfile).toHaveBeenCalledExactlyOnceWith({
      path: "/Users/me/Caches/Winograd/f/repo/foo$(evil).ts",
      profileId: "emacs",
      isFile: true,
    });
    expect(desktopLocalLauncher.openInTerminal).toHaveBeenCalledExactlyOnceWith({
      path: "/Users/me/Caches/Winograd/m/repo",
    });
    expect(desktopLocalLauncher.copyPath).toHaveBeenCalledExactlyOnceWith(
      "/Users/me/Caches/Winograd/m/repo/file.ts",
    );

    vi.mocked(desktopLocalLauncher.openProfile).mockResolvedValueOnce({
      ok: false,
      code: "profile-not-found",
      message: "Custom profile missing.",
    });

    const missingProfile = await executeOpenInDispatch(
      { action: "open-profile", targetPath: "/Users/me/repo", profileId: "gone" },
      executor,
    );

    assert(Predicate.isTagged(missingProfile, "Failure"));
    expect(Cause.squash(missingProfile.cause)).toBeInstanceOf(OpenInDispatchFailedError);
  });

  it("exposes custom profiles only for local-exec and desktop-local modes with a desktop launcher", () => {
    const profiles = [
      { id: "emacs", name: "Emacs", command: "ghostty", args: ["-e", "emacs", "-nw", "{path}"] },
      { id: "emacs", name: "Duplicate", command: "kitty", args: ["{path}"] },
      { id: "nvim", name: "Neovim", command: "ghostty", args: ["-e", "nvim", "{path}"] },
    ];

    expect(
      resolveAvailableCustomOpenProfiles({
        mode: { kind: "local-exec" },
        hasDesktopLocalLauncher: true,
        customProfiles: profiles,
      }).map((profile) => profile.id),
    ).toEqual(["emacs", "nvim"]);

    expect(
      resolveAvailableCustomOpenProfiles({
        mode: { kind: "desktop-local" },
        hasDesktopLocalLauncher: true,
        customProfiles: profiles,
      }).map((profile) => profile.id),
    ).toEqual(["emacs", "nvim"]);

    expect(
      resolveAvailableCustomOpenProfiles({
        mode: { kind: "local-exec" },
        hasDesktopLocalLauncher: false,
        customProfiles: profiles,
      }),
    ).toEqual([]);

    expect(
      resolveAvailableCustomOpenProfiles({
        mode: { kind: "remote-ssh", host: { kind: "ssh-alias", host: "box" } },
        hasDesktopLocalLauncher: true,
        customProfiles: profiles,
      }),
    ).toEqual([]);
  });

  it("returns typed unavailable errors when no environment or route is available", async () => {
    const missingEnv = await executeOpenInDispatch(
      { action: "open-editor", targetPath: "/work/a.ts", editor: "vscode" },
      makeExecutor({ environmentId: null }).executor,
    );

    assert(Predicate.isTagged(missingEnv, "Failure"));
    expect(Cause.squash(missingEnv.cause)).toBeInstanceOf(OpenInEnvironmentRequiredError);

    const noRoute = await executeOpenInDispatch(
      { action: "open-editor", targetPath: "/work/a.ts", editor: "vscode" },
      makeExecutor({ remoteOpen: REMOTE_UNAVAILABLE }).executor,
    );

    assert(Predicate.isTagged(noRoute, "Failure"));
    expect(Cause.squash(noRoute.cause)).toBeInstanceOf(OpenInDispatchUnavailableError);
  });

  it("prefers local-mirror for remote single files on Desktop, materializing and launching the local app without SSH", async () => {
    const desktopLocalLauncher: DesktopLocalLauncherBridge = {
      probeEditors: vi.fn(async () => ["vscode", "file-manager"] as const),
      openPath: vi.fn(async () => ({ ok: true as const })),
      openProfile: vi.fn(async () => ({ ok: true as const })),
      copyPath: vi.fn(async () => ({ ok: true as const })),
      openInTerminal: vi.fn(async () => ({ ok: true as const })),
    };

    const desktopLocalMirror: DesktopLocalMirrorBridge = {
      materializeFile: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/winograd/f/box-1234/repo-abcd/src/app.ts",
        sha256: "a".repeat(64),
        executable: false,
        sizeBytes: 42,
      })),
      closeFile: vi.fn(async () => undefined),
      listStatus: vi.fn(async () => []),
      openWorkspace: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/winograd/m/box-1234/repo-abcd",
        syncedFiles: 12,
        skippedLargeFiles: 0,
        conflictCount: 0,
      })),
      stopMirror: vi.fn(async () => undefined),
      getMirrorState: vi.fn(async () => null),
      listMirrors: vi.fn(async () => []),
      onAccessRequest: vi.fn(() => () => undefined),
      resolveAccess: vi.fn(async () => undefined),
      onStatusChange: vi.fn(() => () => undefined),
      onMirrorStateChange: vi.fn(() => () => undefined),
    };

    const { executor, openInServerEditor, openRemoteUrl } = makeExecutor({
      remoteOpen: REMOTE_UNAVAILABLE,
      desktopLocalLauncher,
      desktopLocalMirror,
      serverSupportsLocalMirror: true,
      canReadRemoteFiles: true,
    });

    const opened = await executeOpenInDispatch(
      {
        action: "open-editor",
        targetPath: "file:///srv/repo/src/app.ts#L12C3",
        editor: "vscode",
        isFile: true,
        projectRoot: "/srv/repo",
      },
      executor,
    );

    assert(AsyncResult.isSuccess(opened));
    expect(opened.value).toBe("local-mirror");
    expect(openInServerEditor).not.toHaveBeenCalled();
    expect(openRemoteUrl).not.toHaveBeenCalled();
    expect(desktopLocalMirror.materializeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId: envId,
      workspaceRoot: "/srv/repo",
      relativePath: "src/app.ts",
    });
    expect(desktopLocalLauncher.openPath).toHaveBeenCalledExactlyOnceWith({
      path: "/cache/winograd/f/box-1234/repo-abcd/src/app.ts",
      editor: "vscode",
      position: { line: 12, column: 3 },
    });

    const copied = await executeOpenInDispatch(
      {
        action: "copy-local-path",
        targetPath: "/srv/repo/src/app.ts",
        isFile: true,
        projectRoot: "/srv/repo",
      },
      executor,
    );

    assert(AsyncResult.isSuccess(copied));
    expect(copied.value).toBe("local-mirror");
    expect(desktopLocalLauncher.copyPath).toHaveBeenCalledExactlyOnceWith(
      "/cache/winograd/f/box-1234/repo-abcd/src/app.ts",
    );
  });

  it("degrades older servers to SSH or server-upgrade-required, and web browsers to desktop-required", () => {
    // Older server without localMirror + SSH route -> degrades cleanly to remote-ssh
    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: REMOTE_SSH_RESOLVED,
        canOperateHost: false,
        isFileTarget: true,
        hasDesktopLocalLauncher: true,
        hasDesktopLocalMirror: true,
        serverSupportsLocalMirror: false,
        canReadRemoteFiles: true,
      }),
    ).toEqual({
      kind: "remote-ssh",
      host: { kind: "ssh-alias", host: "box", username: "dev" },
    });

    // Older server without localMirror + NO SSH route on Desktop -> server-upgrade-required
    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: REMOTE_UNAVAILABLE,
        canOperateHost: false,
        isFileTarget: true,
        hasDesktopLocalLauncher: true,
        hasDesktopLocalMirror: true,
        serverSupportsLocalMirror: false,
        canReadRemoteFiles: true,
      }),
    ).toEqual({ kind: "unavailable", reason: "server-upgrade-required" });

    // Web browser (no Desktop bridge) + NO SSH route -> desktop-required
    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: REMOTE_UNAVAILABLE,
        canOperateHost: false,
        isFileTarget: true,
        hasDesktopLocalLauncher: false,
        hasDesktopLocalMirror: false,
        serverSupportsLocalMirror: true,
        canReadRemoteFiles: true,
      }),
    ).toEqual({ kind: "unavailable", reason: "desktop-required" });
  });

  it("defaults remote workspaces to local-mirror on Desktop even when an SSH route exists, while honoring preferSshOpen and explicit remote-ssh", async () => {
    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: REMOTE_SSH_RESOLVED,
        canOperateHost: false,
        hasDesktopLocalLauncher: true,
        hasDesktopLocalMirror: true,
        serverSupportsLocalMirror: true,
        canReadRemoteFiles: true,
      }),
    ).toEqual({ kind: "local-mirror" });

    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: REMOTE_SSH_RESOLVED,
        canOperateHost: false,
        hasDesktopLocalLauncher: true,
        hasDesktopLocalMirror: true,
        serverSupportsLocalMirror: true,
        canReadRemoteFiles: true,
        preferSshOpen: true,
      }),
    ).toEqual({
      kind: "remote-ssh",
      host: { kind: "ssh-alias", host: "box", username: "dev" },
    });

    expect(
      resolveOpenInDispatchMode({
        environmentId: envId,
        remoteOpen: REMOTE_SSH_RESOLVED,
        canOperateHost: false,
        hasDesktopLocalLauncher: true,
        hasDesktopLocalMirror: true,
        serverSupportsLocalMirror: true,
        canReadRemoteFiles: true,
        transport: "remote-ssh",
      }),
    ).toEqual({
      kind: "remote-ssh",
      host: { kind: "ssh-alias", host: "box", username: "dev" },
    });

    const desktopLocalLauncher: DesktopLocalLauncherBridge = {
      probeEditors: vi.fn(async () => ["cursor", "file-manager"] as const),
      openPath: vi.fn(async () => ({ ok: true as const })),
      openProfile: vi.fn(async () => ({ ok: true as const })),
      copyPath: vi.fn(async () => ({ ok: true as const })),
      openInTerminal: vi.fn(async () => ({ ok: true as const })),
    };

    const desktopLocalMirror: DesktopLocalMirrorBridge = {
      materializeFile: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/winograd/m/box-1234/repo-abcd/README.md",
        sha256: "a".repeat(64),
        executable: false,
        sizeBytes: 10,
      })),
      closeFile: vi.fn(async () => undefined),
      listStatus: vi.fn(async () => []),
      openWorkspace: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/winograd/m/box-1234/repo-abcd",
        syncedFiles: 42,
        skippedLargeFiles: 0,
        conflictCount: 0,
      })),
      stopMirror: vi.fn(async () => undefined),
      getMirrorState: vi.fn(async () => null),
      listMirrors: vi.fn(async () => []),
      onAccessRequest: vi.fn(() => () => undefined),
      resolveAccess: vi.fn(async () => undefined),
      onStatusChange: vi.fn(() => () => undefined),
      onMirrorStateChange: vi.fn(() => () => undefined),
    };

    const { executor, openRemoteUrl } = makeExecutor({
      remoteOpen: REMOTE_SSH_RESOLVED,
      environmentLabel: "Prod Box",
      desktopLocalLauncher,
      desktopLocalMirror,
      serverSupportsLocalMirror: true,
      canReadRemoteFiles: true,
    });

    const openedEditor = await executeOpenInDispatch(
      { action: "open-editor", targetPath: "/srv/repo", editor: "cursor" },
      executor,
    );

    assert(AsyncResult.isSuccess(openedEditor));
    expect(openedEditor.value).toBe("local-mirror");
    expect(openRemoteUrl).not.toHaveBeenCalled();
    expect(desktopLocalMirror.openWorkspace).toHaveBeenCalledWith({
      environmentId: envId,
      environmentLabel: "Prod Box",
      workspaceRoot: "/srv/repo",
      editor: "cursor",
      openSessionId: expect.any(String),
    });
    expect(desktopLocalLauncher.openPath).toHaveBeenCalledWith({
      path: "/cache/winograd/m/box-1234/repo-abcd",
      editor: "cursor",
    });

    const openedTerm = await executeOpenInDispatch(
      { action: "open-terminal", targetPath: "/srv/repo" },
      executor,
    );

    assert(AsyncResult.isSuccess(openedTerm));
    expect(openedTerm.value).toBe("local-mirror");
    expect(desktopLocalLauncher.openInTerminal).toHaveBeenCalledWith({
      path: "/cache/winograd/m/box-1234/repo-abcd",
    });

    const copiedPath = await executeOpenInDispatch(
      { action: "copy-local-path", targetPath: "/srv/repo" },
      executor,
    );

    assert(AsyncResult.isSuccess(copiedPath));
    expect(copiedPath.value).toBe("local-mirror");
    expect(desktopLocalLauncher.copyPath).toHaveBeenCalledWith(
      "/cache/winograd/m/box-1234/repo-abcd",
    );

    const openedProfile = await executeOpenInDispatch(
      { action: "open-profile", targetPath: "/srv/repo", profileId: "emacs" },
      executor,
    );

    assert(AsyncResult.isSuccess(openedProfile));
    expect(openedProfile.value).toBe("local-mirror");
    expect(desktopLocalLauncher.openProfile).toHaveBeenCalledWith({
      path: "/cache/winograd/m/box-1234/repo-abcd",
      profileId: "emacs",
    });
  });
});
