import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { expect } from "vite-plus/test";

import { awaitDetachedSpawn } from "./windowsVerbatimSpawn.ts";

it.effect("reports a synchronous spawn exception as a failure", () =>
  Effect.gen(function* () {
    const error = new Error("invalid spawn options");

    const result = yield* awaitDetachedSpawn(() => {
      throw error;
    }).pipe(Effect.result);

    expect(Result.isFailure(result) && result.failure).toBe(error);
  }),
);
