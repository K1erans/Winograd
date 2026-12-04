import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as NpmRelease from "./npmRelease.ts";

it.effect.each(["latest", "nightly", "1.2.3", "0.1.5-nightly.20261030.1"])(
  "reports no npm release for %s",
  (spec) =>
    Effect.gen(function* () {
      const service = yield* NpmRelease.make();

      expect(yield* service.get({ spec })).toBeNull();
    }),
);

it.effect.each(["--registry=https://example.com", "../other", "other-package@latest", "*", ""])(
  "rejects invalid release specs: %s",
  (spec) =>
    Effect.gen(function* () {
      const service = yield* NpmRelease.make();

      expect(Result.isFailure(yield* service.get({ spec }).pipe(Effect.result))).toBe(true);
    }),
);
