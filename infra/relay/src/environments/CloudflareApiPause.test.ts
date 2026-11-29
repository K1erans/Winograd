import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import type * as RelayDb from "../db.ts";
import { layerFakeRelayDb } from "../testing/fakeRelayDb.ts";
import * as CloudflareApiPause from "./CloudflareApiPause.ts";

const TransactionConnection = SqlClient.TransactionConnection(7);

// Like the Worker's alchemy database proxy: every property read returns
// another proxy, never the client's real transaction key.
const lazyProxy = (): RelayDb.RelayDb["Service"]["$client"] =>
  new Proxy(Object.create(null), { get: () => lazyProxy() });

// Records whether each statement would have joined the ambient transaction.
function layerFakeDb(joinedTransaction: Array<boolean>) {
  const statement = <A>(result: A) =>
    Effect.serviceOption(TransactionConnection).pipe(
      Effect.tap((connection) =>
        Effect.sync(() => joinedTransaction.push(Option.isSome(connection))),
      ),
      Effect.as(result),
    );

  return layerFakeRelayDb({
    $client: lazyProxy(),
    select: () => ({
      from: () => ({ where: () => ({ limit: () => statement([{ pausedUntilMs: 42 }]) }) }),
    }),
    insert: () => ({ values: () => ({ onConflictDoUpdate: () => statement([]) }) }),
  });
}

describe("CloudflareApiPause", () => {
  it.effect("reads and records the pause outside a surrounding transaction", () => {
    const joinedTransaction: Array<boolean> = [];

    return Effect.gen(function* () {
      const pause = yield* CloudflareApiPause.CloudflareApiPause;

      // SAFETY: Test only checks presence of an ambient TransactionConnection service.
      const dummyConnection = {} as SqlClient.TransactionConnection.Service[0];

      const inTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(TransactionConnection, [dummyConnection, 0]));

      expect(yield* inTransaction(pause.pausedUntilMillis)).toBe(42);
      yield* inTransaction(pause.pauseUntil(1_000));

      expect(joinedTransaction).toEqual([false, false]);
    }).pipe(
      Effect.provide(CloudflareApiPause.layer.pipe(Layer.provide(layerFakeDb(joinedTransaction)))),
    );
  });
});
