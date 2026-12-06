import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type { SQL, Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { layerFakeRelayDb } from "../testing/fakeRelayDb.ts";
import { relayEnvironmentLinks } from "../persistence/schema.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

interface LinkUpdateValues {
  readonly revokedAt?: string | null;
  readonly updatedAt?: string;
}

describe("EnvironmentLinks", () => {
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
