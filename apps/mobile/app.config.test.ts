import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

const repoEnv = vi.hoisted(() => {
  const extra: Record<string, string> = {};

  return { extra };
});

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT, ...repoEnv.extra }),
}));

afterEach(() => {
  repoEnv.extra = {};
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined, extraEnv: Record<string, string> = {}) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  repoEnv.extra = extraEnv;

  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "computer.winograd"],
  ["development", "computer.winograd.dev"],
  ["preview", "computer.winograd.preview"],
  ["production", "computer.winograd"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.android?.intentFilters).toBeUndefined();
});

it("ships no upstream apps in the hosted association files", () => {
  expect(appleAppSiteAssociation.applinks.details).toEqual([]);
  expect(assetLinks).toEqual([]);
});

it("ships no Expo account, Apple team, relying party or trace endpoint without builder config", async () => {
  const config = await loadConfig("production");

  expect(config.owner).toBeUndefined();
  expect(config.extra?.eas).toEqual({ observe: { endpointUrl: "https://observe.invalid" } });
  expect(config.updates?.enabled).toBe(false);
  expect(config.updates?.url).toBeUndefined();
  expect(config.ios?.appleTeamId).toBeUndefined();
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.android?.intentFilters).toBeUndefined();
  expect(config.extra?.observability.tracesUrl).toBeNull();
});

it("takes the Expo account, Apple team and relying party from builder config", async () => {
  const config = await loadConfig("production", {
    EAS_PROJECT_ID: "00000000-0000-4000-8000-000000000000",
    EXPO_OWNER: "example-owner",
    EXPO_APPLE_TEAM_ID: "ABCDE12345",
    EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("clerk.example.test$")}`,
  });

  expect(config.owner).toBe("example-owner");
  expect(config.extra?.eas?.projectId).toBe("00000000-0000-4000-8000-000000000000");
  expect(config.updates?.url).toBe("https://u.expo.dev/00000000-0000-4000-8000-000000000000");
  expect(config.updates?.enabled).toBe(true);
  expect(config.ios?.appleTeamId).toBe("ABCDE12345");
  expect(config.ios?.associatedDomains).toEqual([
    "applinks:clerk.example.test",
    "webcredentials:clerk.example.test",
  ]);
});
