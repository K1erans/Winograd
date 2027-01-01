import { describe, expect, it, vi } from "vite-plus/test";

import {
  configuredHostedAppUrl,
  hasHostedPairingRequest,
  isHostedStaticApp,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://hosted.example.test/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
    expect(hasHostedPairingRequest(url)).toBe(true);
  });
  it("builds no hosted origin match unless a hosted app is configured", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");

    expect(configuredHostedAppUrl()).toBeUndefined();
    expect(isHostedStaticApp(new URL("https://hosted.example.test/"))).toBe(false);

    vi.stubEnv("VITE_HOSTED_APP_URL", "https://hosted.example.test");

    expect(isHostedStaticApp(new URL("https://hosted.example.test/pair"))).toBe(true);
    vi.unstubAllEnvs();
  });
});
