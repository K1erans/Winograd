import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  resolveAdvertisedEndpointPairingUrl,
  resolveLocalVersionStatusLabel,
} from "./ConnectionsSettings.logic";
describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("resolveAdvertisedEndpointPairingUrl", () => {
  const endpoint = {
    id: "tailscale-https",
    label: "Tailscale HTTPS",
    provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: true },
    httpBaseUrl: "https://host.tailnet.example.ts.net:3773",
    wsBaseUrl: "wss://host.tailnet.example.ts.net:3773",
    reachability: "private-network",
    compatibility: { hostedHttpsApp: "compatible", desktopApp: "compatible" },
    source: "desktop-addon",
    status: "available",
  } satisfies AdvertisedEndpoint;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("shares the endpoint's own pairing page when no hosted app is configured", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");

    expect(resolveAdvertisedEndpointPairingUrl(endpoint, "PAIRCODE")).toBe(
      "https://host.tailnet.example.ts.net:3773/pair#token=PAIRCODE",
    );
  });

  it("shares a hosted pairing link only when a hosted app is configured", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://hosted.example.test");

    expect(resolveAdvertisedEndpointPairingUrl(endpoint, "PAIRCODE")).toBe(
      "https://hosted.example.test/pair?host=https%3A%2F%2Fhost.tailnet.example.ts.net%3A3773#token=PAIRCODE",
    );
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
