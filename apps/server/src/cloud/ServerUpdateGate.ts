import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

type TryRun = <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<Option.Option<A>, E>;

export class ServerUpdateGate extends Context.Service<
  ServerUpdateGate,
  {
    readonly admit: TryRun;
    readonly acquirePermit: Effect.Effect<Option.Option<Effect.Effect<void>>>;
    readonly handoff: TryRun;
  }
>()("wino/cloud/ServerUpdateGate") {}

// Run commits share permits with installers. A successful handoff keeps them all until this
// process exits, including the launcher's delay between acknowledging and stopping the server.
export const layer = Layer.effect(
  ServerUpdateGate,
  Effect.gen(function* () {
    const capacity = Number.MAX_SAFE_INTEGER;
    const gate = yield* Semaphore.make(capacity);

    const acquirePermit = Effect.uninterruptible(
      Effect.gen(function* () {
        if (!(yield* gate.takeIfAvailable(1))) return Option.none<Effect.Effect<void>>();
        let released = false;
        return Option.some(
          Effect.suspend(() => {
            if (released) return Effect.void;
            released = true;
            return gate.release(1);
          }),
        );
      }),
    );

    const handoff = Effect.fn("ServerUpdateGate.handoff")(function* <A, E>(
      effect: Effect.Effect<A, E>,
    ) {
      if (!(yield* gate.takeIfAvailable(capacity))) return Option.none<A>();

      return yield* effect.pipe(
        Effect.asSome,
        Effect.onError(() => gate.release(capacity)),
      );
    }, Effect.uninterruptible);

    return ServerUpdateGate.of({
      admit: gate.withPermitsIfAvailable(1),
      acquirePermit,
      handoff,
    });
  }),
);
