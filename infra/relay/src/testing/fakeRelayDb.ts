import * as Layer from "effect/Layer";

import * as RelayDb from "../db.ts";

/** Builds a partial Drizzle `RelayDb` test double without double-casting at every call site. */
export function fakeRelayDb<T extends object>(methods: T): RelayDb.RelayDb["Service"] {
  // SAFETY: test doubles stub only the Drizzle query-builder chains the code under test calls.
  return methods as RelayDb.RelayDb["Service"];
}

export function layerFakeRelayDb<T extends object>(methods: T) {
  return Layer.succeed(RelayDb.RelayDb, fakeRelayDb(methods));
}
