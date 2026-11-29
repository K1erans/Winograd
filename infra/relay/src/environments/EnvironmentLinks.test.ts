import * as NodeServices from "@effect/platform-node/NodeServices";
import { PGlite } from "@electric-sql/pglite";
import { EnvironmentId } from "@t3tools/contracts";
import { drizzle } from "drizzle-orm/pglite";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SQL, Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { layerFakeRelayDb } from "../testing/fakeRelayDb.ts";
import { relayEnvironmentLinks } from "../persistence/schema.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

interface InsertedLinkValues {
  readonly holdWebhooksWhileOffline: SQL;
  readonly updatedAt: string;
}

interface LinkUpdateValues {
  readonly revokedAt?: string | null;
  readonly updatedAt?: string;
}

describe("EnvironmentLinks", () => {
  it.effect("carries the webhook-hold opt-in over only from links with the same key", () => {
    const inserted: Array<InsertedLinkValues> = [];
    const revoked: Array<{ readonly values: LinkUpdateValues; readonly condition: SQL }> = [];

    const layerDb = layerFakeRelayDb({
      $client: {
        withTransaction: (effect: Effect.Effect<unknown>) => effect,
      },
      execute: () => Effect.void,
      update: () => ({
        set: (values: LinkUpdateValues) => ({
          where: (condition: SQL) =>
            Effect.sync(() => {
              revoked.push({ values, condition });
            }),
        }),
      }),
      insert: () => ({
        values: (values: InsertedLinkValues) => {
          inserted.push(values);

          return { onConflictDoUpdate: () => Effect.void };
        },
      }),
    });

    return Effect.gen(function* () {
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      yield* links.upsert({
        userId: "user-1",
        request: {
          proof: "test-proof",
          notificationsEnabled: false,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled: true,
        },
        proof: {
          iss: "t3-env:env-1",
          aud: "https://relay.example.test",
          sub: "env-1",
          jti: "jti-1",
          iat: 0,
          exp: 60,
          challenge: "challenge-1",
          environmentId: EnvironmentId.make("env-1"),
          environmentPublicKey: "public-key-1",
          descriptor: {
            environmentId: EnvironmentId.make("env-1"),
            label: "Laptop",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          },
          endpoint: {
            httpBaseUrl: "https://a.example",
            wsBaseUrl: "wss://a.example",
            providerKind: "cloudflare_tunnel",
          },
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
          scopes: ["managed_tunnels"],
        },
        endpoint: {
          httpBaseUrl: "https://a.example",
          wsBaseUrl: "wss://a.example",
          providerKind: "cloudflare_tunnel",
        },
      });
      const query = new PgDialect().sqlToQuery(inserted[0]!.holdWebhooksWhileOffline);
      expect(query.sql).toContain("environment_public_key");
      expect(query.params).toEqual(["env-1", "public-key-1"]);
      expect(revoked).toHaveLength(1);
      expect(revoked[0]?.values.revokedAt).toEqual(inserted[0]?.updatedAt);
      const priorLinks = new PgDialect().sqlToQuery(revoked[0]!.condition);
      expect(priorLinks.sql).toContain('"user_id" <>');
      expect(priorLinks.sql).toContain('"revoked_at" is null');
      expect(priorLinks.params).toEqual(["env-1", "public-key-1", "user-1"]);
    }).pipe(Effect.provide(EnvironmentLinks.layer.pipe(Layer.provide(layerDb))));
  });

  it.effect("updates Live Activities only on the matching active link", () =>
    Effect.gen(function* () {
      const pg = yield* Effect.acquireRelease(
        Effect.promise(() => PGlite.create()),
        (client) => Effect.promise(() => client.close()),
      );

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const migrationsDir = yield* path.fromFileUrl(
        new URL("../../migrations/postgres/", import.meta.url),
      );

      for (const name of (yield* fs.readDirectory(migrationsDir)).toSorted()) {
        const migration = yield* fs.readFileString(`${migrationsDir}${name}/migration.sql`);
        yield* Effect.promise(() => pg.exec(migration));
      }

      const db = drizzle({ client: pg });
      const matching = { userId: "user-1", environmentId: "env-1", environmentPublicKey: "key-1" };
      const revoked = { ...matching, environmentId: "revoked-env" };
      const timestamp = "2026-01-01T00:00:00.000Z";

      const rows = [
        matching,
        { ...matching, userId: "user-2" },
        { ...matching, environmentId: "env-2" },
        { ...matching, userId: "user-3", environmentPublicKey: "key-2" },
        { ...revoked, revokedAt: timestamp },
      ];

      yield* Effect.promise(() =>
        db.insert(relayEnvironmentLinks).values(
          rows.map((row) => ({
            ...row,
            endpointHttpBaseUrl: "https://environment.test",
            endpointWsBaseUrl: "wss://environment.test",
            endpointProviderKind: "cloudflare_tunnel",
            createdAt: timestamp,
            updatedAt: timestamp,
          })),
        ),
      );

      // PGlite returns promises where the production Drizzle driver returns Effects.
      const layerEffectDb = layerFakeRelayDb({
        update: (table: typeof relayEnvironmentLinks) => ({
          set: (values: Partial<typeof relayEnvironmentLinks.$inferInsert>) => ({
            where: (condition: SQL | undefined) => ({
              returning: (fields: { environmentId: typeof relayEnvironmentLinks.environmentId }) =>
                Effect.promise(() =>
                  db.update(table).set(values).where(condition).returning(fields),
                ),
            }),
          }),
        }),
      });

      const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
        Effect.provide(EnvironmentLinks.layer.pipe(Layer.provide(layerEffectDb))),
      );

      expect(
        yield* links.updateLiveActivityPreference({ ...matching, liveActivitiesEnabled: false }),
      ).toBe(true);
      expect(
        yield* links.updateLiveActivityPreference({
          ...matching,
          environmentPublicKey: "key-2",
          liveActivitiesEnabled: false,
        }),
      ).toBe(false);
      expect(
        yield* links.updateLiveActivityPreference({ ...revoked, liveActivitiesEnabled: false }),
      ).toBe(false);

      const updated = yield* Effect.promise(() => db.select().from(relayEnvironmentLinks));
      expect(
        updated
          .filter((row) => !row.liveActivitiesEnabled)
          .map(({ userId, environmentId }) => ({
            userId,
            environmentId,
          })),
      ).toEqual([{ userId: matching.userId, environmentId: matching.environmentId }]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("revokes only the active link owned by the requesting user", () => {
    const updateValues: Array<LinkUpdateValues> = [];
    const whereConditions: Array<SQL> = [];

    const layerDb = layerFakeRelayDb({
      update: (table: Table) => {
        expect(table).toBe(relayEnvironmentLinks);

        return {
          set: (values: LinkUpdateValues) => {
            updateValues.push(values);

            return {
              where: (condition: SQL) => {
                whereConditions.push(condition);

                return {
                  returning: () => {
                    return Effect.succeed([{ environmentId: "env-1" }]);
                  },
                };
              },
            };
          },
        };
      },
    });

    return Effect.gen(function* () {
      const links = yield* EnvironmentLinks.EnvironmentLinks;

      const revoked = yield* links.revokeForUser({
        userId: "user-1",
        environmentId: "env-1",
      });

      expect(revoked).toBe(true);
      expect(updateValues).toHaveLength(1);
      expect(updateValues[0]?.revokedAt).toEqual(updateValues[0]?.updatedAt);
      expect(Predicate.isString(updateValues[0]?.revokedAt)).toBe(true);
      expect(whereConditions).toHaveLength(1);

      const dialect = new PgDialect();
      const query = dialect.sqlToQuery(whereConditions[0]!);
      expect(query.sql).toContain('"relay_environment_links"."user_id" = $1');
      expect(query.sql).toContain('"relay_environment_links"."environment_id" = $2');
      expect(query.sql).toContain('"relay_environment_links"."revoked_at" is null');
      expect(query.params).toEqual(["user-1", "env-1"]);
    }).pipe(Effect.provide(EnvironmentLinks.layer.pipe(Layer.provide(layerDb))));
  });
});
