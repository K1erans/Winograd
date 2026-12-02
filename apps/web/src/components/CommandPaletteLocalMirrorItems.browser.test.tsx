import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type DesktopLocalLauncherBridge,
  type DesktopLocalMirrorBridge,
  type DesktopLocalMirrorWorkspaceStatus,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPalette";

// SAFETY: each cast only widens an empty initial value to the type the tests later assign.
const testState = vi.hoisted(() => ({
  environments: [] as ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly connection: { readonly phase: "connected" };
    readonly serverConfig: null;
    readonly entry: {
      readonly target: { readonly kind: "remote"; readonly environmentId: EnvironmentId };
    };
  }>,
  // SAFETY: widens the empty initial array to the project list assigned in the test.
  projects: [] as ReadonlyArray<Project>,
  // SAFETY: widens undefined to the optional active thread assigned in the test.
  activeThread: undefined as Thread | undefined,
  canOpenLocally: true,
  dispatch: vi.fn(async () => ({ _tag: "Success", value: "local-mirror" })),
}));

vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({ environments: testState.environments }),
  useEnvironment: (environmentId: EnvironmentId | null) =>
    testState.environments.find((env) => env.environmentId === environmentId) ?? null,
}));

vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();

  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: testState.activeThread,
    }),
  };
});

vi.mock("../state/entities", async (original) => {
  const actual = await original<typeof import("../state/entities")>();
  const { projectKey } = await import("@t3tools/client-runtime/state/entities");

  return {
    ...actual,
    useProjects: () => testState.projects,
    useProjectLookups: () => ({
      projectByKey: new Map(
        testState.projects.map(
          (project) =>
            [
              projectKey({ environmentId: project.environmentId, projectId: project.id }),
              project,
            ] as const,
        ),
      ),
    }),
  };
});

vi.mock("../openInDispatch", async (original) => ({
  ...(await original<typeof import("../openInDispatch")>()),
  useOpenInDispatch: () => ({
    mode: testState.canOpenLocally
      ? { kind: "local-mirror" as const }
      : { kind: "local-exec" as const },
    canOpenLocally: testState.canOpenLocally,
    canOpenOverSsh: false,
    hasDesktopLocalLauncher: true,
    desktopLocalEditors: ["vscode", "file-manager"] as const,
    remoteCapableEditors: [] as const,
    dispatch: testState.dispatch,
  }),
}));

describe("CommandPalette Local Mirrors", () => {
  it("lists active mirrors across environments with Open, Reveal, Copy Local Path, Pin/Unpin, Stop & Remove, and top-level workspace commands", async () => {
    const envA = EnvironmentId.make("env-prod");
    const envB = EnvironmentId.make("env-staging");
    const projectId = ProjectId.make("proj-alpha");

    useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
    testState.dispatch.mockClear();
    testState.canOpenLocally = true;
    testState.environments = [
      {
        environmentId: envA,
        label: "Prod Box",
        connection: { phase: "connected" },
        serverConfig: null,
        entry: { target: { kind: "remote", environmentId: envA } },
      },
      {
        environmentId: envB,
        label: "Staging VM",
        connection: { phase: "connected" },
        serverConfig: null,
        entry: { target: { kind: "remote", environmentId: envB } },
      },
    ];
    testState.projects = [
      {
        id: projectId,
        environmentId: envA,
        title: "Alpha",
        workspaceRoot: "/srv/alpha",
        repositoryIdentity: null,
        defaultModelSelection: null,
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
        scripts: [],
      },
    ];
    testState.activeThread = makeThreadFixture({
      environmentId: envA,
      projectId,
      id: ThreadId.make("thread-alpha"),
      title: "Alpha work",
    });

    const openPath = vi.fn(async () => ({ ok: true as const }));
    const copyPath = vi.fn(async () => ({ ok: true as const }));
    const pinMirror = vi.fn(async ({ pinned }: { pinned: boolean }) => pinned);

    const removeMirror = vi.fn(async () => ({
      removed: true,
      action: "trashed" as const,
      reclaimedBytes: 2048,
    }));

    const mirrors: readonly DesktopLocalMirrorWorkspaceStatus[] = [
      {
        environmentId: envA,
        workspaceRoot: "/srv/alpha",
        localPath: "/cache/m/prod/alpha",
        state: "synced",
        syncedFiles: 42,
        skippedLargeFiles: 0,
        conflicts: [],
        readOnly: false,
      },
      {
        environmentId: envB,
        workspaceRoot: "/srv/beta",
        localPath: "/cache/m/staging/beta",
        state: "paused",
        syncedFiles: 12,
        skippedLargeFiles: 1,
        conflicts: [],
        readOnly: false,
      },
    ];

    const localLauncher: DesktopLocalLauncherBridge = {
      probeEditors: vi.fn(async () => ["vscode", "file-manager"] as const),
      openPath,
      openProfile: vi.fn(async () => ({ ok: true as const })),
      copyPath,
      openInTerminal: vi.fn(async () => ({ ok: true as const })),
    };

    const localMirror: DesktopLocalMirrorBridge = {
      materializeFile: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/f/prod/alpha/a.ts",
        sha256: "a".repeat(64),
        executable: false,
        sizeBytes: 10,
      })),
      closeFile: vi.fn(async () => undefined),
      listStatus: vi.fn(async () => []),
      openWorkspace: vi.fn(async () => ({
        ok: true as const,
        localPath: "/cache/m/prod/alpha",
        syncedFiles: 42,
        skippedLargeFiles: 0,
        conflictCount: 0,
      })),
      stopMirror: vi.fn(async () => undefined),
      pinMirror,
      removeMirror,
      getCacheStats: vi.fn(async () => ({
        totalBytes: 4096,
        configuredCapBytes: 5_000_000_000,
        effectiveCapBytes: 5_000_000_000,
        freeDiskBytes: 100_000_000_000,
        mirrorCount: 2,
        singleFileCount: 0,
        pinnedCount: 1,
        dirtyCount: 0,
        conflictedCount: 0,
        standbyCount: 0,
        pendingTrashCount: 0,
        entries: [
          {
            key: "k1",
            kind: "mirror" as const,
            environmentId: envA,
            workspaceRoot: "/srv/alpha",
            localPath: "/cache/m/prod/alpha",
            openCount: 3,
            lastOpenedAt: 1000,
            lastActivityAt: 1000,
            sizeBytes: 2048,
            pinned: true,
            active: true,
            dirty: false,
            conflictCount: 0,
          },
        ],
      })),
      getMirrorState: vi.fn(async () => mirrors[0]!),
      listMirrors: vi.fn(async () => mirrors),
      onAccessRequest: vi.fn(() => () => undefined),
      resolveAccess: vi.fn(async () => undefined),
      onStatusChange: vi.fn(() => () => undefined),
      onMirrorStateChange: vi.fn(() => () => undefined),
    };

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
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

      // Top-level Open Workspace Locally command
      openCommandPalette({ query: "Open Workspace Locally" });
      const openWorkspaceRow = page.getByRole("option", { name: /Open Workspace Locally/ });
      await expect.element(openWorkspaceRow).toBeVisible();
      await userEvent.click(openWorkspaceRow);
      await vi.waitFor(() =>
        expect(testState.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            action: "open-editor",
            targetPath: "/srv/alpha",
            transport: "local-mirror",
          }),
        ),
      );

      // Top-level Copy Local Workspace Path command
      openCommandPalette({ query: "Copy Local Workspace Path" });
      const copyWorkspaceRow = page.getByRole("option", { name: /Copy Local Workspace Path/ });
      await expect.element(copyWorkspaceRow).toBeVisible();
      await userEvent.click(copyWorkspaceRow);
      await vi.waitFor(() => expect(copyPath).toHaveBeenCalledWith("/cache/m/prod/alpha"));
      copyPath.mockClear();

      // Local Mirrors submenu listing mirrors across environments
      openCommandPalette({ query: "Local Mirrors" });
      const submenuRow = page.getByRole("option", { name: /Local Mirrors/ });
      await expect.element(submenuRow).toBeVisible();
      await userEvent.click(submenuRow);

      await expect.element(page.getByRole("option", { name: /alpha.*Prod Box/i })).toBeVisible();
      await expect.element(page.getByRole("option", { name: /beta.*Staging VM/i })).toBeVisible();

      // Open alpha mirror submenu and verify all actions
      await userEvent.click(page.getByRole("option", { name: /alpha.*Prod Box/i }));
      await expect.element(page.getByRole("option", { name: /^Open$/ })).toBeVisible();
      await expect.element(page.getByRole("option", { name: /^Reveal$/ })).toBeVisible();
      await expect.element(page.getByRole("option", { name: /^Copy Local Path$/ })).toBeVisible();
      await expect.element(page.getByRole("option", { name: /^Unpin$/ })).toBeVisible();
      await expect.element(page.getByRole("option", { name: /^Stop & Remove$/ })).toBeVisible();

      // Open action
      await userEvent.click(page.getByRole("option", { name: /^Open$/ }));
      await vi.waitFor(() =>
        expect(openPath).toHaveBeenCalledWith({
          path: "/cache/m/prod/alpha",
          editor: "vscode",
        }),
      );

      // Reveal action
      openCommandPalette({ query: "Local Mirrors" });
      await userEvent.click(page.getByRole("option", { name: /Local Mirrors/ }));
      await userEvent.click(page.getByRole("option", { name: /alpha.*Prod Box/i }));
      await userEvent.click(page.getByRole("option", { name: /^Reveal$/ }));
      await vi.waitFor(() =>
        expect(openPath).toHaveBeenCalledWith({
          path: "/cache/m/prod/alpha",
          editor: "file-manager",
          reveal: true,
        }),
      );

      // Copy Local Path action
      openCommandPalette({ query: "Local Mirrors" });
      await userEvent.click(page.getByRole("option", { name: /Local Mirrors/ }));
      await userEvent.click(page.getByRole("option", { name: /alpha.*Prod Box/i }));
      await userEvent.click(page.getByRole("option", { name: /^Copy Local Path$/ }));
      await vi.waitFor(() => expect(copyPath).toHaveBeenCalledWith("/cache/m/prod/alpha"));

      // Unpin action
      openCommandPalette({ query: "Local Mirrors" });
      await userEvent.click(page.getByRole("option", { name: /Local Mirrors/ }));
      await userEvent.click(page.getByRole("option", { name: /alpha.*Prod Box/i }));
      await userEvent.click(page.getByRole("option", { name: /^Unpin$/ }));
      await vi.waitFor(() =>
        expect(pinMirror).toHaveBeenCalledWith({
          environmentId: envA,
          workspaceRoot: "/srv/alpha",
          pinned: false,
        }),
      );

      // Stop & Remove action on beta
      openCommandPalette({ query: "Local Mirrors" });
      await userEvent.click(page.getByRole("option", { name: /Local Mirrors/ }));
      await userEvent.click(page.getByRole("option", { name: /beta.*Staging VM/i }));
      await userEvent.click(page.getByRole("option", { name: /^Stop & Remove$/ }));
      await vi.waitFor(() =>
        expect(removeMirror).toHaveBeenCalledWith({
          environmentId: envB,
          workspaceRoot: "/srv/beta",
          force: true,
        }),
      );
    } finally {
      Object.defineProperty(window, "desktopBridge", {
        configurable: true,
        value: previousDesktopBridge,
      });
    }
  });
});
