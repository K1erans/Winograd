import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  RelayLiveActivityRegistrationRequest,
  type RelayAgentActivityAggregateState,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import type { Table } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { layerFakeRelayDb } from "../testing/fakeRelayDb.ts";
import { relayLiveActivities } from "../persistence/schema.ts";
import * as LiveActivities from "./LiveActivities.ts";

const decodeLiveActivityRegistration = Schema.decodeUnknownSync(
  RelayLiveActivityRegistrationRequest,
);

interface LiveActivityWriteValues {
  readonly userId?: string;
  readonly deviceId?: string;
  readonly remoteStartedAt?: string | null;
  readonly endedAt?: string | null | typeof relayLiveActivities.endedAt;
  readonly lastAggregateJson?: string | null;
  readonly lastLiveActivityDeliveryAt?: string | null;
}

const aggregate: RelayAgentActivityAggregateState = {
  title: "T3 Code",
  subtitle: "Agent work in progress",
  activeCount: 1,
  updatedAt: "2026-05-25T00:00:00.000Z",
  activities: [
    {
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread"),
      projectTitle: "Project",
      threadTitle: "Thread",
      modelTitle: "gpt-5.4",
      phase: "running",
      status: "Working",
      updatedAt: "2026-05-25T00:00:00.000Z",
      deepLink: "/threads/env/thread",
    },
  ],
};

describe("LiveActivities", () => {
  it.effect("keeps the arming time when the current card re-registers its token", () => {
    const armedAt = "2026-05-25T00:00:00.000Z";
    const insertedValues: Array<LiveActivityWriteValues> = [];
    const conflictSets: Array<LiveActivityWriteValues | undefined> = [];

    const layerDb = layerFakeRelayDb({
      select: () => ({
        from: () => ({
          where: () =>
            Effect.succeed([{ activityPushToken: "current-token", remoteStartedAt: armedAt }]),
        }),
      }),
      update: () => ({ set: () => ({ where: () => Effect.void }) }),
      insert: () => ({
        values: (values: LiveActivityWriteValues) => {
          insertedValues.push(values);

          return {
            onConflictDoUpdate: (config: { readonly set?: LiveActivityWriteValues }) => {
              conflictSets.push(config.set);

              return Effect.void;
            },
          };
        },
      }),
    });

    const register = (activityPushToken: string) =>
      Effect.flatMap(LiveActivities.LiveActivities, (liveActivities) =>
        liveActivities.register({
          userId: "user-1",
          registration: decodeLiveActivityRegistration({
            deviceId: "device-1",
            activityPushToken,
          }),
        }),
      );

    return Effect.gen(function* () {
      yield* register("current-token");
      yield* register("new-card-token");

      expect(insertedValues[0]).toMatchObject({ remoteStartedAt: armedAt });
      expect(conflictSets[0]).toMatchObject({ remoteStartedAt: armedAt, lastAggregateJson: null });
      expect(insertedValues[1]?.remoteStartedAt).not.toBe(armedAt);
      expect(conflictSets[1]?.remoteStartedAt).not.toBe(armedAt);
    }).pipe(Effect.provide(LiveActivities.layer.pipe(Layer.provide(layerDb))));
  });

  it.effect("preserves ended state when a delayed update delivery is marked", () => {
    const insertedValues: Array<LiveActivityWriteValues> = [];

    const conflictConfigs: Array<{
      readonly set?: LiveActivityWriteValues;
    }> = [];

    const layerDb = layerFakeRelayDb({
      insert: (table: Table) => {
        expect(table).toBe(relayLiveActivities);

        return {
          values: (values: LiveActivityWriteValues) => {
            insertedValues.push(values);

            return {
              onConflictDoUpdate: (config: { readonly set?: LiveActivityWriteValues }) => {
                conflictConfigs.push(config);

                return Effect.void;
              },
            };
          },
        };
      },
    });

    return Effect.gen(function* () {
      const liveActivities = yield* LiveActivities.LiveActivities;
      yield* liveActivities.markDelivery({
        userId: "user-2",
        deviceId: "device-1",
        kind: "live_activity_update",
        aggregate,
        deliveredAt: "2026-05-25T00:00:10.000Z",
      });

      expect(insertedValues).toEqual([
        expect.objectContaining({
          userId: "user-2",
          deviceId: "device-1",
          endedAt: null,
        }),
      ]);
      expect(conflictConfigs[0]?.set).toEqual(
        expect.objectContaining({
          endedAt: relayLiveActivities.endedAt,
          lastLiveActivityDeliveryAt: "2026-05-25T00:00:10.000Z",
        }),
      );
    }).pipe(Effect.provide(LiveActivities.layer.pipe(Layer.provide(layerDb))));
  });
});
