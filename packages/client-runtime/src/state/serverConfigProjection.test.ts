import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { applyServerConfigProjection, reuseUnchanged } from "./serverConfigProjection.ts";

const encodeSettings = Schema.encodeSync(ServerSettings);
const decodeSettings = Schema.decodeSync(ServerSettings);

// SAFETY: the projection reads only the config fields each test fills in and never decodes them.
const configFixture = <Fields extends object>(fields: Fields) => fields as Fields & ServerConfig;

// SAFETY: the projection reads only the event fields each test fills in and never decodes them.
const eventFixture = <Fields extends object>(fields: Fields) =>
  fields as Fields & ServerConfigStreamEvent;

describe("reuseUnchanged", () => {
  const provider = (checkedAt: string, skills: ReadonlyArray<string>) => ({
    instanceId: "claude",
    checkedAt,
    models: [{ slug: "opus", name: "Opus" }],
    skills: skills.map((name) => ({ name })),
  });

  it("takes the new value when keys or lengths change", () => {
    const previous = [provider("a", ["x"])];
    const next = reuseUnchanged(previous, [provider("a", ["x", "z"])]);
    expect(next[0]!.skills).toHaveLength(2);
    expect(next[0]!.models).toBe(previous[0]!.models);
    const dropped = reuseUnchanged({ a: 1, b: 2 }, { a: 1 });
    expect(dropped).toEqual({ a: 1 });
  });
});

describe("applyServerConfigProjection settingsUpdated", () => {
  it("keeps unchanged settings sections when one field changes", () => {
    const settings = {
      favorites: [{ provider: "claude", model: "opus" }],
      providerInstances: {
        claude: { driver: "claudeAgent", config: { launchArgs: "" } },
        codex: { driver: "codex" },
      },
    };

    const current = Option.some({
      config: configFixture({ settings }),
      latestEvent: eventFixture({}),
      source: "live" as const,
    });

    const next = applyServerConfigProjection(
      current,
      eventFixture({
        type: "settingsUpdated",
        payload: {
          settings: {
            favorites: [{ provider: "claude", model: "opus" }],
            providerInstances: {
              claude: { driver: "claudeAgent", config: { launchArgs: "--verbose" } },
              codex: { driver: "codex" },
            },
          },
        },
      }),
    );

    // SAFETY: the projection reuses the fixture's settings sections, so the result has its shape.
    const nextSettings = Option.getOrThrow(next).config.settings as ServerConfig["settings"] &
      typeof settings;

    expect(nextSettings.favorites).toBe(settings.favorites);
    expect(nextSettings.providerInstances.codex).toBe(settings.providerInstances.codex);
    expect(nextSettings.providerInstances.claude.config.launchArgs).toBe("--verbose");
  });

  it("keeps the settings object when an update repeats the current settings", () => {
    const wire = encodeSettings(DEFAULT_SERVER_SETTINGS);
    const decode = () => decodeSettings(structuredClone(wire));
    const settings = decode();

    const current = Option.some({
      config: configFixture({ settings }),
      latestEvent: eventFixture({}),
      source: "live" as const,
    });

    const next = applyServerConfigProjection(
      current,
      eventFixture({
        type: "settingsUpdated",
        payload: { settings: decode() },
      }),
    );

    expect(Option.getOrThrow(next).config).toBe(Option.getOrThrow(current).config);
  });
});

describe("applyServerConfigProjection provider catalogs", () => {
  const provider = <Fields extends object>(fields: Fields) => {
    const entry = { instanceId: "claude", checkedAt: "a", models: [], ...fields };

    // SAFETY: the projection reads only the provider fields each test fills in.
    return entry as typeof entry & ServerConfig["providers"][number];
  };

  const projection = (providers: ServerConfig["providers"]) =>
    Option.some({
      config: configFixture({ providers }),
      latestEvent: eventFixture({}),
      source: "cache" as const,
    });

  const apply = <Fields extends object>(current: ReturnType<typeof projection>, event: Fields) =>
    Option.getOrThrow(applyServerConfigProjection(current, eventFixture(event))).config
      .providers[0]!;

  it("keeps held slash commands and skills when the server sends a digest in their place", () => {
    const slashCommands = [{ name: "compact" }];
    const skills = [{ name: "review", path: "/skills/review", enabled: true }];

    const held = provider({
      slashCommands,
      skills,
      catalogDigest: "d1",
      loadedCatalogDigest: "d1",
    });

    const sent = <Fields extends object>(fields: Fields) =>
      provider({ slashCommands: [], skills: [], catalogDigest: "d1", ...fields });

    const reconnected = apply(projection([held]), {
      type: "snapshot",
      config: { providers: [sent({ checkedAt: "b" })] },
    });

    expect(reconnected).toMatchObject({ checkedAt: "b", loadedCatalogDigest: "d1" });
    expect(reconnected.slashCommands).toBe(slashCommands);
    expect(reconnected.skills).toBe(skills);

    // A changed catalog keeps the stale lists; the old marker says they need a reload.
    const { slashCommands: _c, skills: _s, ...delta } = sent({ catalogDigest: "d2" });

    const changed = apply(projection([held]), {
      type: "providerStatusDeltas",
      payload: { providers: [delta] },
    });

    expect(changed).toMatchObject({ catalogDigest: "d2", loadedCatalogDigest: "d1" });
    expect(changed.skills).toBe(skills);

    // Lists cached before digests existed carry over without a marker.
    const legacy = apply(projection([provider({ slashCommands, skills })]), {
      type: "providerStatuses",
      payload: { providers: [sent({})] },
    });

    expect(legacy.slashCommands).toBe(slashCommands);
    expect(legacy.loadedCatalogDigest).toBeUndefined();
  });
});
