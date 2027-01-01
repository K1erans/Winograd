import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";

import {
  AUTO_UPDATE_IDLE_MS,
  type AutoUpdateInput,
  autoDownloadVersion,
  autoLocalUpdateVersion,
  autoUpdateOffReason,
  autoUpdateTargetKeys,
  canAutomaticallyUpdateServer,
  decideAutoUpdate,
  describeAutoUpdateStatus,
  desktopRestartTargets,
  isAppIdleForUpdate,
  recordAutoUpdateAttempts,
} from "./autoUpdate.logic";

function desktopState(overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return {
    enabled: true,
    status: "up-to-date",
    channel: "latest",
    currentVersion: "1.0.0",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
    ...overrides,
  };
}

function baseInput(overrides: Partial<AutoUpdateInput> = {}): AutoUpdateInput {
  return {
    offReason: null,
    runActive: false,
    downloading: false,
    downloadVersion: null,
    runKeys: [],
    restartBlockers: 0,
    attempts: new Map(),
    now: 1_000_000,
    ...overrides,
  };
}

describe("autoUpdate.logic", () => {
  it("keeps preview, managed, and disabled builds out of automatic updates", () => {
    expect(
      autoUpdateOffReason({
        appVersion: "1.0.0-preview.20261227.1",
        state: desktopState(),
        managedDenial: undefined,
      }),
    ).toContain("Preview");
    expect(
      autoUpdateOffReason({
        appVersion: "1.0.0",
        state: desktopState(),
        managedDenial: "Updates are managed by Acme.",
      }),
    ).toBe("Updates are managed by Acme.");
    expect(
      autoUpdateOffReason({
        appVersion: "1.0.0",
        state: desktopState({ enabled: false, status: "disabled", message: "Updater off." }),
        managedDenial: undefined,
      }),
    ).toBe("Updater off.");
    expect(
      autoUpdateOffReason({
        appVersion: "1.0.0",
        state: desktopState({ status: "downloaded", downloadedVersion: "1.0.1" }),
        managedDenial: undefined,
      }),
    ).toBeNull();
  });

  it("never automatically retries a build that failed to apply or was refused", () => {
    expect(
      autoLocalUpdateVersion(
        desktopState({
          status: "downloaded",
          downloadedVersion: "1.0.1",
          notAppliedVersion: "1.0.1",
        }),
      ),
    ).toBeNull();
    expect(
      autoLocalUpdateVersion(
        desktopState({
          status: "downloaded",
          downloadedVersion: "1.0.1",
          refusedInstallVersion: "1.0.1",
        }),
      ),
    ).toBeNull();
    expect(
      autoLocalUpdateVersion(
        desktopState({
          status: "downloaded",
          downloadedVersion: "1.0.2",
          notAppliedVersion: "1.0.1",
          refusedInstallVersion: "1.0.1",
        }),
      ),
    ).toBe("1.0.2");
    expect(
      autoDownloadVersion(
        desktopState({
          status: "available",
          availableVersion: "1.0.1",
          notAppliedVersion: "1.0.1",
        }),
      ),
    ).toBeNull();
    expect(
      autoDownloadVersion(
        desktopState({
          status: "available",
          availableVersion: "1.0.1",
          refusedInstallVersion: "1.0.1",
        }),
      ),
    ).toBeNull();
    expect(
      autoDownloadVersion(
        desktopState({
          status: "available",
          availableVersion: "1.0.1",
          errorContext: "download",
          canRetry: true,
        }),
      ),
    ).toBeNull();
    expect(
      autoDownloadVersion(
        desktopState({
          status: "available",
          availableVersion: "1.0.2",
          notAppliedVersion: "1.0.1",
        }),
      ),
    ).toBe("1.0.2");
  });

  it("downloads an available build before waiting on threads", () => {
    expect(
      decideAutoUpdate(
        baseInput({
          downloadVersion: "1.0.1",
          restartBlockers: 2,
        }),
      ),
    ).toEqual({ kind: "download", key: "download:1.0.1" });
  });

  it("waits while threads are active or still syncing, then runs when idle", () => {
    expect(
      decideAutoUpdate(
        baseInput({
          runKeys: ["app@1.0.1"],
          restartBlockers: null,
        }),
      ),
    ).toEqual({ kind: "wait-sync" });

    expect(
      decideAutoUpdate(
        baseInput({
          runKeys: ["app@1.0.1"],
          restartBlockers: 2,
        }),
      ),
    ).toEqual({ kind: "wait-threads", count: 2 });

    expect(
      decideAutoUpdate(
        baseInput({
          runKeys: ["app@1.0.1"],
          restartBlockers: 0,
        }),
      ),
    ).toEqual({ kind: "run", keys: ["app@1.0.1"] });
  });

  it("backs off failed versions exponentially and resumes immediately for a newer version", () => {
    const t0 = 1_000_000;
    const once = recordAutoUpdateAttempts(new Map(), ["app@1.0.1"], t0);
    expect(
      decideAutoUpdate(baseInput({ runKeys: ["app@1.0.1"], attempts: once, now: t0 + 10_000 })),
    ).toEqual({ kind: "wait-retry", at: t0 + 60 * 60_000 });

    expect(
      decideAutoUpdate(
        baseInput({ runKeys: ["app@1.0.1"], attempts: once, now: t0 + 60 * 60_000 }),
      ),
    ).toEqual({ kind: "run", keys: ["app@1.0.1"] });

    const twice = recordAutoUpdateAttempts(once, ["app@1.0.1"], t0 + 60 * 60_000);
    expect(
      decideAutoUpdate(
        baseInput({ runKeys: ["app@1.0.1"], attempts: twice, now: t0 + 60 * 60_000 + 1000 }),
      ),
    ).toEqual({ kind: "wait-retry", at: t0 + 3 * 60 * 60_000 });

    expect(
      decideAutoUpdate(baseInput({ runKeys: ["app@1.0.2"], attempts: twice, now: t0 + 10_000 })),
    ).toEqual({ kind: "run", keys: ["app@1.0.2"] });

    // A newly connected server runs on its own without pulling backed-off targets back in.
    expect(
      decideAutoUpdate(
        baseInput({
          runKeys: ["app@1.0.1", "server:a@1.0.1", "server:b@1.0.1"],
          attempts: recordAutoUpdateAttempts(once, ["server:a@1.0.1"], t0),
          now: t0 + 60_000,
        }),
      ),
    ).toEqual({ kind: "run", keys: ["server:b@1.0.1"] });
  });

  it("only allows automatic server updates on boot services that support staging and idle checks", () => {
    const env = (
      capabilities: Partial<ExecutionEnvironmentDescriptor["capabilities"]>,
    ): ExecutionEnvironmentDescriptor => ({
      environmentId: EnvironmentId.make("env-1"),
      label: "Linux",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities: {
        repositoryIdentity: true,
        ...capabilities,
      },
    });

    expect(canAutomaticallyUpdateServer(undefined)).toBe(false);
    expect(
      canAutomaticallyUpdateServer(
        env({
          serverSelfUpdate: "desktop-managed",
          serverUpdateStaging: true,
          serverUpdateIdleCheck: true,
        }),
      ),
    ).toBe(false);
    expect(
      canAutomaticallyUpdateServer(
        env({
          serverSelfUpdate: "boot-service",
          serverUpdateStaging: true,
        }),
      ),
    ).toBe(false);
    expect(
      canAutomaticallyUpdateServer(
        env({
          serverSelfUpdate: "boot-service",
          serverUpdateStaging: true,
          serverUpdateIdleCheck: true,
        }),
      ),
    ).toBe(true);
  });

  it("includes primary, desktop-local, and connected secondary SSH routes in desktop restart targets", () => {
    const primary = EnvironmentId.make("primary");
    const sshSecondary = EnvironmentId.make("ssh-secondary");
    const disconnectedSsh = EnvironmentId.make("ssh-offline");
    const directRemote = EnvironmentId.make("direct");

    const targets = desktopRestartTargets(
      [],
      new Map([
        [
          primary,
          {
            entry: {
              environmentId: primary,
              label: "Local",
              enabled: true,
              target: { _tag: "PrimaryConnectionTarget" },
            },
            connection: { phase: "connected" },
          },
        ],
        [
          sshSecondary,
          {
            entry: {
              environmentId: sshSecondary,
              label: "Box",
              enabled: true,
              target: { _tag: "DirectConnectionTarget", httpBaseUrl: "http://10.0.0.2:3773" },
              alternateRoutes: [
                {
                  target: { _tag: "SshConnectionTarget", host: "box" },
                },
              ],
            },
            connection: { phase: "connected" },
          },
        ],
        [
          disconnectedSsh,
          {
            entry: {
              environmentId: disconnectedSsh,
              label: "Offline",
              enabled: true,
              target: { _tag: "SshConnectionTarget", host: "offline" },
            },
            connection: { phase: "disconnected" },
          },
        ],
        [
          directRemote,
          {
            entry: {
              environmentId: directRemote,
              label: "Direct",
              enabled: true,
              target: { _tag: "DirectConnectionTarget", httpBaseUrl: "http://10.0.0.3:3773" },
            },
            connection: { phase: "connected" },
          },
        ],
      ]) as unknown as Parameters<typeof desktopRestartTargets>[1],
    );

    expect([...targets]).toEqual([primary, sshSecondary]);
  });

  it("checks app inactivity including elapsed run time", async () => {
    const now = 10_000_000;
    expect(
      await isAppIdleForUpdate(
        { getAppIdleMs: async () => AUTO_UPDATE_IDLE_MS - 1 },
        undefined,
        now,
      ),
    ).toBe(false);
    expect(
      await isAppIdleForUpdate({ getAppIdleMs: async () => AUTO_UPDATE_IDLE_MS }, undefined, now),
    ).toBe(true);
    expect(
      await isAppIdleForUpdate(
        { getAppIdleMs: async () => AUTO_UPDATE_IDLE_MS },
        now - (AUTO_UPDATE_IDLE_MS + 10_000),
        now,
      ),
    ).toBe(false);
    expect(
      await isAppIdleForUpdate(
        {
          getAppIdleMs: async () => {
            throw new Error("unavailable");
          },
        },
        undefined,
        now,
      ),
    ).toBe(false);
  });

  it("formats target keys and user-facing status descriptions", () => {
    expect(
      autoUpdateTargetKeys({
        localVersion: "1.0.1",
        servers: [{ environmentId: EnvironmentId.make("srv-1"), targetVersion: "1.0.1" }],
      }),
    ).toEqual(["app@1.0.1", "server:srv-1@1.0.1"]);

    expect(describeAutoUpdateStatus({ kind: "wait-threads", count: 1 }, String)).toBe(
      "Waiting for 1 thread to finish.",
    );
    expect(describeAutoUpdateStatus({ kind: "wait-threads", count: 3 }, String)).toBe(
      "Waiting for 3 threads to finish.",
    );
    expect(describeAutoUpdateStatus({ kind: "wait-user" }, String)).toContain("10 minutes");
    expect(describeAutoUpdateStatus({ kind: "wait-retry", at: 123 }, () => "14:00")).toBe(
      "Will try again at 14:00.",
    );
  });
});
