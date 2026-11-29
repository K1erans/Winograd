import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import { Predicate } from "effect";

const REFRESH_TIMEOUT = Duration.seconds(30);

type Entry<A> = Data.TaggedEnum<{
  Empty: {};
  Scanning: { readonly scan: Deferred.Deferred<A> };
  Ready: { readonly value: A; readonly expiresAtNanos: bigint; readonly refreshing: boolean };
}>;

interface EntryDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: Entry<this["A"]>;
}

const Entry = Data.taggedEnum<EntryDefinition>();

// Shared scans survive caller cancellation; monotonic TTL bounds cache age.
// Warm reads return stale data while a scope-owned, bounded refresh runs.
export const staleWhileRevalidate = Effect.fn("StaleWhileRevalidate.make")(function* <A>(
  discover: Effect.Effect<A>,
  ttl: Duration.Input,
) {
  const ttlNanos = Duration.toNanosUnsafe(Duration.fromInputUnsafe(ttl));
  const scope = yield* Effect.scope;
  const state = yield* Ref.make<Entry<A>>(Entry.Empty());

  const settle = Effect.fn("StaleWhileRevalidate.settle")(function* (exit: Exit.Exit<A>) {
    const now = yield* Clock.monotonicTimeNanos;
    yield* Ref.update(state, (entry): Entry<A> =>
      Exit.isSuccess(exit)
        ? Entry.Ready({ value: exit.value, expiresAtNanos: now + ttlNanos, refreshing: false })
        : Predicate.isTagged(entry, "Ready")
          ? { ...entry, refreshing: false }
          : Entry.Empty(),
    );
  });

  const fork = (scan: Effect.Effect<unknown>) =>
    scan.pipe(Effect.ignoreCause({ log: true }), Effect.interruptible, Effect.forkIn(scope));

  const firstScan = (scan: Deferred.Deferred<A>) =>
    fork(
      discover.pipe(
        Effect.onExit((exit) => settle(exit).pipe(Effect.andThen(Deferred.done(scan, exit)))),
      ),
    );

  const refresh = fork(discover.pipe(Effect.onExit(settle), Effect.timeoutOption(REFRESH_TIMEOUT)));

  return Effect.gen(function* () {
    const now = yield* Clock.monotonicTimeNanos;

    // Claiming a scan and starting it are one uninterruptible step: a caller
    // interrupted between them would leave a claimed scan that never runs.
    const result = yield* Ref.modify(
      state,
      (entry): readonly [readonly [Effect.Effect<unknown>, Effect.Effect<A>], Entry<A>] =>
        Entry.$match(entry, {
          Empty: () => {
            const scan = Deferred.makeUnsafe<A>();

            return [[firstScan(scan), Deferred.await(scan)], Entry.Scanning({ scan })] as const;
          },
          Scanning: (scanning) => [[Effect.void, Deferred.await(scanning.scan)], scanning] as const,
          Ready: (ready) =>
            ready.refreshing || ready.expiresAtNanos > now
              ? ([[Effect.void, Effect.succeed(ready.value)], ready] as const)
              : ([[refresh, Effect.succeed(ready.value)], { ...ready, refreshing: true }] as const),
        }),
    ).pipe(
      Effect.flatMap(([start, result]) => Effect.as(start, result)),
      Effect.uninterruptible,
    );

    return yield* result;
  });
});
