import * as Data from "effect/Data";
import * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as TxQueue from "effect/TxQueue";
import * as TxRef from "effect/TxRef";

export interface KeyedCoalescingWorker<K, V, R = never> {
  readonly enqueue: (key: K, value: V) => Effect.Effect<void>;
  readonly drainKey: (key: K) => Effect.Effect<void>;
  /**
   * Waits for the key's in-flight batch, then processes its pending value, including anything
   * enqueued meanwhile, in the caller's fiber, ignoring failures as the worker does. Unlike
   * `drainKey`, it never waits for other keys' queued batches.
   */
  readonly flushKey: (key: K) => Effect.Effect<void, never, R>;
}

type KeyState<V> = Data.TaggedEnum<{
  Queued: { readonly value: V };
  Active: {};
  ActiveWithPending: { readonly next: V };
}>;

interface KeyStateDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: KeyState<this["A"]>;
}

const KeyState = Data.taggedEnum<KeyStateDefinition>();

type WorkerState<K, V> = Data.TaggedEnum<{
  Open: {
    readonly keys: ReadonlyMap<K, KeyState<V>>;
    /** Queue entries whose batch `flushKey` already took; the dispatcher drops them. */
    readonly staleEntries: ReadonlyMap<K, number>;
  };
  Closed: { readonly activeKeys: ReadonlySet<K> };
}>;

interface WorkerStateDefinition extends Data.TaggedEnum.WithGenerics<2> {
  readonly taggedEnum: WorkerState<this["A"], this["B"]>;
}

const WorkerState = Data.taggedEnum<WorkerStateDefinition>();
const isClosed = WorkerState.$is("Closed");

type FlushClaim<V> = Data.TaggedEnum<{
  Active: {};
  Idle: {};
  Claimed: { readonly value: V };
}>;

interface FlushClaimDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: FlushClaim<this["A"]>;
}

const FlushClaim = Data.taggedEnum<FlushClaimDefinition>();

export const makeKeyedCoalescingWorker = Effect.fn(
  "KeyedCoalescingWorker.makeKeyedCoalescingWorker",
)(function* <K, V, E, R>(options: {
  readonly merge: (current: V, next: V) => V;
  readonly process: (key: K, value: V) => Effect.Effect<void, E, R>;
}): Effect.fn.Return<KeyedCoalescingWorker<K, V, R>, never, Scope.Scope | R> {
  const stateRef = yield* TxRef.make<WorkerState<K, V>>(
    WorkerState.Open({ keys: new Map<K, KeyState<V>>(), staleEntries: new Map<K, number>() }),
  );

  const queue = yield* Effect.acquireRelease(TxQueue.unbounded<K>(), (q) =>
    TxRef.update(stateRef, (state): WorkerState<K, V> => {
      if (isClosed(state)) return state;
      const activeKeys = new Set<K>();

      for (const [key, entry] of state.keys) {
        if (!KeyState.$is("Queued")(entry)) {
          activeKeys.add(key);
        }
      }

      return WorkerState.Closed({ activeKeys });
    }).pipe(Effect.andThen(TxQueue.shutdown(q)), Effect.tx),
  );

  const completeKey = (key: K): Effect.Effect<void> =>
    TxRef.modify(stateRef, (state): [boolean, WorkerState<K, V>] => {
      if (isClosed(state)) {
        if (!state.activeKeys.has(key)) return [false, state];
        const activeKeys = new Set(state.activeKeys);
        activeKeys.delete(key);

        return [false, WorkerState.Closed({ activeKeys })];
      }

      const entry = state.keys.get(key);

      if (entry === undefined) {
        return [false, state];
      }

      const keys = new Map(state.keys);

      if (KeyState.$is("ActiveWithPending")(entry)) {
        keys.set(key, KeyState.Queued({ value: entry.next }));

        return [true, WorkerState.Open({ keys, staleEntries: state.staleEntries })];
      }

      keys.delete(key);

      return [false, WorkerState.Open({ keys, staleEntries: state.staleEntries })];
    }).pipe(
      Effect.flatMap((shouldRequeue) => (shouldRequeue ? TxQueue.offer(queue, key) : Effect.void)),
      Effect.tx,
      Effect.asVoid,
    );

  const takeNext = TxQueue.take(queue).pipe(
    Effect.flatMap((key) =>
      TxRef.modify(
        stateRef,
        (state): [{ readonly key: K; readonly value: V } | null, WorkerState<K, V>] => {
          if (isClosed(state)) {
            return [null, state];
          }

          // A key's stale entries are older than its live one, so they are reached first.
          const stale = state.staleEntries.get(key) ?? 0;

          if (stale > 0) {
            const staleEntries = new Map(state.staleEntries);

            if (stale === 1) staleEntries.delete(key);
            else staleEntries.set(key, stale - 1);

            return [null, WorkerState.Open({ keys: state.keys, staleEntries })];
          }

          const entry = state.keys.get(key);

          if (entry === undefined || !KeyState.$is("Queued")(entry)) {
            return [null, state];
          }

          const keys = new Map(state.keys);
          keys.set(key, KeyState.Active());

          return [
            { key, value: entry.value },
            WorkerState.Open({ keys, staleEntries: state.staleEntries }),
          ];
        },
      ),
    ),
    Effect.tx,
  );

  const runBatch = (key: K, value: V) =>
    Effect.suspend(() => options.process(key, value)).pipe(
      Effect.ignoreCause,
      Effect.ensuring(completeKey(key)),
    );

  yield* Effect.uninterruptibleMask((restore) =>
    restore(takeNext).pipe(
      Effect.flatMap((item) =>
        item === null
          ? Effect.void
          : restore(Effect.suspend(() => options.process(item.key, item.value))).pipe(
              Effect.ignoreCause,
              Effect.ensuring(completeKey(item.key)),
            ),
      ),
    ),
  ).pipe(Effect.forever, Effect.forkScoped);

  const enqueue: KeyedCoalescingWorker<K, V, R>["enqueue"] = (key, value) =>
    TxRef.modify(stateRef, (state): [boolean, WorkerState<K, V>] => {
      if (isClosed(state)) {
        return [false, state];
      }

      const keys = new Map(state.keys);
      const existing = keys.get(key);

      if (existing === undefined) {
        keys.set(key, KeyState.Queued({ value }));

        return [true, WorkerState.Open({ keys, staleEntries: state.staleEntries })];
      }

      keys.set(
        key,
        KeyState.$match(existing, {
          Queued: (queued) => KeyState.Queued({ value: options.merge(queued.value, value) }),
          Active: () => KeyState.ActiveWithPending({ next: value }),
          ActiveWithPending: (pending) =>
            KeyState.ActiveWithPending({ next: options.merge(pending.next, value) }),
        }),
      );

      return [false, WorkerState.Open({ keys, staleEntries: state.staleEntries })];
    }).pipe(
      Effect.flatMap((shouldOffer) => (shouldOffer ? TxQueue.offer(queue, key) : Effect.void)),
      Effect.tx,
      Effect.asVoid,
    );

  const drainKey: KeyedCoalescingWorker<K, V, R>["drainKey"] = (key) =>
    TxRef.get(stateRef).pipe(
      Effect.tap((state) => {
        const busy = WorkerState.$match(state, {
          Open: (open) => open.keys.has(key),
          Closed: (closed) => closed.activeKeys.has(key),
        });

        return busy ? Effect.txRetry : Effect.void;
      }),
      Effect.asVoid,
      Effect.tx,
    );

  const isActive = (state: WorkerState<K, V>, key: K) =>
    WorkerState.$match(state, {
      Open: (open) => {
        const entry = open.keys.get(key);

        return entry !== undefined && !KeyState.$is("Queued")(entry);
      },
      Closed: (closed) => closed.activeKeys.has(key),
    });

  const awaitInactive = (key: K) =>
    TxRef.get(stateRef).pipe(
      Effect.tap((state) => (isActive(state, key) ? Effect.txRetry : Effect.void)),
      Effect.tx,
    );

  // A claimed key gives up its queue entry, so output after the flush queues behind other keys.
  const claimPending = (key: K) =>
    TxRef.modify(stateRef, (state): [FlushClaim<V>, WorkerState<K, V>] => {
      if (isActive(state, key)) return [FlushClaim.Active(), state];

      // Closing drops queued work, so a closed worker has nothing left to flush.
      if (isClosed(state)) return [FlushClaim.Idle(), state];
      const entry = state.keys.get(key);

      if (entry === undefined || !KeyState.$is("Queued")(entry)) return [FlushClaim.Idle(), state];
      const keys = new Map(state.keys);
      keys.set(key, KeyState.Active());
      const staleEntries = new Map(state.staleEntries);
      staleEntries.set(key, (staleEntries.get(key) ?? 0) + 1);

      return [FlushClaim.Claimed({ value: entry.value }), WorkerState.Open({ keys, staleEntries })];
    }).pipe(Effect.tx);

  // Only the wait is interruptible: a claimed value is always processed and its key released,
  // as it would be had the worker taken it.
  const flushKey: KeyedCoalescingWorker<K, V, R>["flushKey"] = (key) =>
    Effect.uninterruptibleMask((restore) => {
      const flush: Effect.Effect<void, never, R> = restore(awaitInactive(key)).pipe(
        Effect.andThen(claimPending(key)),
        Effect.flatMap((claim) =>
          FlushClaim.$match(claim, {
            Active: () => flush,
            Idle: () => Effect.void,
            Claimed: ({ value }) => runBatch(key, value),
          }),
        ),
      );

      return flush;
    });

  return { enqueue, drainKey, flushKey } satisfies KeyedCoalescingWorker<K, V, R>;
});
