import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import { Predicate } from "effect";

const REFRESH_TIMEOUT = Duration.seconds(30);

type Entry<A> = Data.TaggedEnum<{
  Empty: {};
  Scanning: { readonly scan: Deferred.Deferred<A> };
  Ready: {
    readonly value: A;
    readonly expiresAtNanos: bigint;
    readonly refresh: Deferred.Deferred<void> | undefined;
  };
}>;

interface EntryDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: Entry<this["A"]>;
}

const Entry = Data.taggedEnum<EntryDefinition>();

// Shared scans survive caller cancellation; monotonic TTL bounds cache age.
// Warm reads return stale data while a scope-owned, bounded refresh runs;
// `settled` waits for it, so a caller served stale data can follow up.
export const staleWhileRevalidate = Effect.fn("StaleWhileRevalidate.make")(function* <A>(
  discover: Effect.Effect<A>,
  ttl: Duration.Input,
) {
  const ttlNanos = Duration.toNanosUnsafe(Duration.fromInputUnsafe(ttl));
  const scope = yield* Effect.scope;
  const state = yield* Ref.make<Entry<A>>(Entry.Empty());

  const settle = Effect.fn("StaleWhileRevalidate.settle")(function* (exit: Exit.Exit<A>) {
    const now = yield* Clock.monotonicTimeNanos;

    const previous = yield* Ref.getAndUpdate(state, (entry): Entry<A> =>
      Exit.isSuccess(exit)
        ? Entry.Ready({ value: exit.value, expiresAtNanos: now + ttlNanos, refresh: undefined })
        : Predicate.isTagged(entry, "Ready")
          ? { ...entry, refresh: undefined }
          : Entry.Empty(),
    );

    if (Predicate.isTagged(previous, "Ready") && previous.refresh !== undefined) {
      yield* Deferred.succeed(previous.refresh, undefined);
    }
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

  // A refresh interrupted by scope close before it starts never settles; release its waiters.
  yield* Scope.addFinalizer(
    scope,
    Ref.get(state).pipe(
      Effect.flatMap((entry) =>
        Predicate.isTagged(entry, "Ready") && entry.refresh !== undefined
          ? Deferred.succeed(entry.refresh, undefined)
          : Effect.void,
      ),
    ),
  );

  const currentValue = (fallback: A) =>
    Ref.get(state).pipe(
      Effect.map((entry) => (Predicate.isTagged(entry, "Ready") ? entry.value : fallback)),
    );

  // `settled` joins or claims an expired entry's refresh and waits for that one attempt.
  const lookup = Effect.fn("StaleWhileRevalidate.lookup")(function* (settled: boolean) {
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
          Ready: (ready) => {
            const awaitRefresh = (pending: Deferred.Deferred<void>) =>
              settled
                ? Deferred.await(pending).pipe(Effect.andThen(currentValue(ready.value)))
                : Effect.succeed(ready.value);

            if (ready.refresh !== undefined) {
              return [[Effect.void, awaitRefresh(ready.refresh)], ready] as const;
            }

            if (ready.expiresAtNanos > now) {
              return [[Effect.void, Effect.succeed(ready.value)], ready] as const;
            }

            const pending = Deferred.makeUnsafe<void>();

            return [[refresh, awaitRefresh(pending)], { ...ready, refresh: pending }] as const;
          },
        }),
    ).pipe(
      Effect.flatMap(([start, result]) => Effect.as(start, result)),
      Effect.uninterruptible,
    );

    return yield* result;
  });

  const read = lookup(false);
  const settled = lookup(true);

  return { read, settled };
});
