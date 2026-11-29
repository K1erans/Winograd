import * as Data from "effect/Data";
import * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as TxQueue from "effect/TxQueue";
import * as TxRef from "effect/TxRef";

export interface KeyedCoalescingWorker<K, V> {
  readonly enqueue: (key: K, value: V) => Effect.Effect<void>;
  readonly drainKey: (key: K) => Effect.Effect<void>;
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
  Open: { readonly keys: ReadonlyMap<K, KeyState<V>> };
  Closed: { readonly activeKeys: ReadonlySet<K> };
}>;

interface WorkerStateDefinition extends Data.TaggedEnum.WithGenerics<2> {
  readonly taggedEnum: WorkerState<this["A"], this["B"]>;
}

const WorkerState = Data.taggedEnum<WorkerStateDefinition>();
const isClosed = WorkerState.$is("Closed");

export const makeKeyedCoalescingWorker = Effect.fn(
  "KeyedCoalescingWorker.makeKeyedCoalescingWorker",
)(function* <K, V, E, R>(options: {
  readonly merge: (current: V, next: V) => V;
  readonly process: (key: K, value: V) => Effect.Effect<void, E, R>;
}): Effect.fn.Return<KeyedCoalescingWorker<K, V>, never, Scope.Scope | R> {
  const stateRef = yield* TxRef.make<WorkerState<K, V>>(
    WorkerState.Open({ keys: new Map<K, KeyState<V>>() }),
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

        return [true, WorkerState.Open({ keys })];
      }

      keys.delete(key);

      return [false, WorkerState.Open({ keys })];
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

          const entry = state.keys.get(key);

          if (entry === undefined || !KeyState.$is("Queued")(entry)) {
            return [null, state];
          }

          const keys = new Map(state.keys);
          keys.set(key, KeyState.Active());

          return [{ key, value: entry.value }, WorkerState.Open({ keys })];
        },
      ),
    ),
    Effect.tx,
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

  const enqueue: KeyedCoalescingWorker<K, V>["enqueue"] = (key, value) =>
    TxRef.modify(stateRef, (state): [boolean, WorkerState<K, V>] => {
      if (isClosed(state)) {
        return [false, state];
      }

      const keys = new Map(state.keys);
      const existing = keys.get(key);

      if (existing === undefined) {
        keys.set(key, KeyState.Queued({ value }));

        return [true, WorkerState.Open({ keys })];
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

      return [false, WorkerState.Open({ keys })];
    }).pipe(
      Effect.flatMap((shouldOffer) => (shouldOffer ? TxQueue.offer(queue, key) : Effect.void)),
      Effect.tx,
      Effect.asVoid,
    );

  const drainKey: KeyedCoalescingWorker<K, V>["drainKey"] = (key) =>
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

  return { enqueue, drainKey } satisfies KeyedCoalescingWorker<K, V>;
});
