import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as HeapAttribution from "./HeapAttribution.ts";

const MB = 1024 * 1024;

describe("HeapAttribution", () => {
  it.effect("samples heap only on root/external-parent spans and skips nested spans", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const baseTracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      let heapBytes = 100 * MB;
      let heapReads = 0;
      const attribution = yield* HeapAttribution.make(baseTracer, () => {
        heapReads += 1;
        return heapBytes;
      });

      yield* Effect.gen(function* () {
        // Nested child spans must not call heapUsed() or get wrapped.
        yield* Effect.sync(() => {
          heapBytes += 12 * MB;
        }).pipe(Effect.withSpan("child.work"));
        yield* Effect.void.pipe(Effect.withSpan("child.nested"));
      }).pipe(
        Effect.withSpan("ws.rpc.example", { root: true }),
        Effect.provideService(Tracer.Tracer, attribution.tracer),
      );

      // Only the root span reads heap on start and end (2 total, not 6).
      assert.equal(heapReads, 2);
      const rootSpan = spans.find((span) => span.name === "ws.rpc.example");
      const childSpan = spans.find((span) => span.name === "child.work");
      assert.equal(rootSpan?.attributes.get("memory.heap_growth_bytes"), 12 * MB);
      assert.equal(childSpan?.attributes.get("memory.heap_growth_bytes"), undefined);

      // Top-level spans with a remote ExternalSpan parent are also sampled.
      heapReads = 0;
      const externalParent = Tracer.externalSpan({
        traceId: "a".repeat(32),
        spanId: "b".repeat(16),
      });
      yield* Effect.sync(() => {
        heapBytes += 10 * MB;
      }).pipe(
        Effect.withSpan("http.request", { parent: externalParent }),
        Effect.provideService(Tracer.Tracer, attribution.tracer),
      );
      assert.equal(heapReads, 2);
      const httpSpan = spans.find((span) => span.name === "http.request");
      assert.equal(httpSpan?.attributes.get("memory.heap_growth_bytes"), 10 * MB);
    }),
  );

  it.effect("preserves server.heap.spike detection with root-only suspect attribution", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const baseTracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        let heapBytes = 100 * MB;
        const attribution = yield* HeapAttribution.make(baseTracer, () => heapBytes);
        yield* attribution.run;
        // Let the sampler record the baseline tick.
        yield* Effect.yieldNow;

        yield* Effect.sync(() => {
          heapBytes += 140 * MB;
        }).pipe(
          Effect.withSpan("ws.rpc.heavyOperation", { root: true }),
          Effect.provideService(Tracer.Tracer, attribution.tracer),
        );

        yield* TestClock.adjust("1 second");

        const spikeSpan = spans.find((span) => span.name === "server.heap.spike");
        assert.isDefined(spikeSpan);
        assert.equal(Option.isNone(spikeSpan!.parent), true);
        assert.equal(spikeSpan!.attributes.get("growthMb"), 140);
        assert.deepStrictEqual(spikeSpan!.attributes.get("suspects"), [
          "ws.rpc.heavyOperation +140 MB",
        ]);
      }),
    ),
  );
});
