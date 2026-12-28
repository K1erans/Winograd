// Add-on code the host runs by itself: schedules, event observers and the turn interceptor.
import type { AddonId, AddonTurnNotice } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Cron from "effect/Cron";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { AddonEvent, AddonTurn } from "./AddonBridge.ts";
import type { AddonContext } from "./authoring.ts";
import type { AddonDefinition, AddonScheduleDefinition } from "./definition.ts";
import { type AddonCallFailure, callAddon } from "./invoke.ts";

type Log = (level: "info" | "warn" | "error", message: string, source: string) => void;

const failureText = (failure: AddonCallFailure, deadline: Duration.Duration) =>
  failure.kind === "timeout"
    ? `It did not finish within ${Duration.format(deadline)}.`
    : failure.message;

const untilNext = (when: AddonScheduleDefinition["when"]) =>
  when.kind === "every"
    ? Effect.succeed(when.every)
    : Effect.map(Clock.currentTimeMillis, (now) =>
        Duration.millis(Math.max(0, Cron.next(when.cron, now).getTime() - now)),
      );

/**
 * Runs a schedule for as long as the fiber lives. With `skip` a tick that finds a run still going
 * is dropped; with `queue` it waits for that run, and at most one tick waits.
 */
export const runSchedule = Effect.fn("AddonHost.runSchedule")(function* (
  schedule: AddonScheduleDefinition,
  ctx: () => AddonContext,
  log: Log,
) {
  const source = `schedule:${schedule.id}`;
  const running = yield* Semaphore.make(1);
  let waiting = false;

  const run = callAddon(schedule.run, [ctx()], schedule.timeout).pipe(
    Effect.catch((failure) =>
      Effect.sync(() => log("error", failureText(failure, schedule.timeout), source)),
    ),
    Effect.asVoid,
  );

  const tick =
    schedule.overlap === "skip"
      ? running
          .withPermitsIfAvailable(1)(run)
          .pipe(
            Effect.tap((ran) =>
              Option.isNone(ran)
                ? Effect.sync(() =>
                    log("info", "Skipped: the previous run is still going.", source),
                  )
                : Effect.void,
            ),
          )
      : waiting
        ? Effect.sync(() => log("info", "Skipped: a run is already waiting.", source))
        : Effect.suspend(() => {
            waiting = true;

            return running.withPermits(1)(
              Effect.suspend(() => {
                waiting = false;

                return run;
              }),
            );
          });

  return yield* untilNext(schedule.when).pipe(
    Effect.flatMap(Effect.sleep),
    Effect.andThen(Effect.forkChild(Effect.suspend(() => tick))),
    Effect.forever,
  );
});

const EVENT_DEADLINE = Duration.seconds(10);
const EVENT_BACKLOG = 64;

/**
 * An add-on's own line of events: `offer` never waits, so a slow observer cannot hold up others or
 * the event stream. When its backlog is full the newest event is dropped and logged.
 */
export const observeAddonEvents = Effect.fn("AddonHost.observeEvents")(function* (
  onEvent: NonNullable<AddonDefinition["onEvent"]>,
  ctx: () => AddonContext,
  log: Log,
) {
  const backlog = yield* Queue.dropping<AddonEvent>(EVENT_BACKLOG);

  yield* Queue.take(backlog).pipe(
    Effect.flatMap((event) =>
      callAddon(onEvent, [ctx(), event], EVENT_DEADLINE).pipe(
        Effect.catch((failure) =>
          Effect.sync(() => log("error", failureText(failure, EVENT_DEADLINE), "hook:onEvent")),
        ),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  return {
    offer: (event: AddonEvent) =>
      Queue.offer(backlog, event).pipe(
        Effect.tap((taken) =>
          taken
            ? Effect.void
            : Effect.sync(() =>
                log(
                  "warn",
                  `Dropped a ${event.kind} event: the observer is behind.`,
                  "hook:onEvent",
                ),
              ),
        ),
        Effect.asVoid,
      ),
  };
});

export interface AddonTurnHook {
  readonly addonId: AddonId;
  readonly addonName: string;
  readonly hook: NonNullable<AddonDefinition["beforeTurnSend"]>;
  readonly ctx: AddonContext;
  readonly log: Log;
}

const TurnAnswer = Schema.Union([
  Schema.Struct({ action: Schema.Literal("allow") }),
  Schema.Struct({ action: Schema.Literal("block"), reason: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ action: Schema.Literal("rewrite"), prompt: Schema.String }),
]);

const decodeTurnAnswer = Schema.decodeUnknownOption(TurnAnswer);

export type AddonTurnDecision =
  | {
      readonly action: "allow";
      /** The text to send, rewritten or not. */
      readonly prompt: string;
      readonly notices: ReadonlyArray<AddonTurnNotice>;
    }
  /** notices[0] is the add-on that blocked. */
  | {
      readonly action: "block";
      readonly notices: readonly [AddonTurnNotice, ...ReadonlyArray<AddonTurnNotice>];
    };

/**
 * Each hook in turn, in the order given: the first block stops, rewrites chain. A hook that throws
 * or answers nonsense allows, with an error in its log. It only ever changes the prompt text.
 */
export const composeBeforeTurnSend = Effect.fn("AddonHost.composeBeforeTurnSend")(function* (
  hooks: ReadonlyArray<AddonTurnHook>,
  turn: AddonTurn,
) {
  let prompt = turn.prompt;
  const notices: Array<AddonTurnNotice> = [];

  const notice = (hook: AddonTurnHook, kind: AddonTurnNotice["kind"], reason: string | undefined) =>
    Effect.map(Clock.currentTimeMillis, (now): AddonTurnNotice => {
      const made = {
        addonId: hook.addonId,
        addonName: hook.addonName,
        kind,
        at: DateTime.formatIso(DateTime.makeUnsafe(now)),
      };

      return reason === undefined ? made : { ...made, reason };
    });

  for (const hook of hooks) {
    const source = "hook:beforeTurnSend";

    const answered = yield* callAddon(
      hook.hook.run,
      [hook.ctx, { ...turn, prompt }],
      hook.hook.timeout,
    ).pipe(Effect.result);

    if (Result.isFailure(answered)) {
      const failure = answered.failure;

      if (failure.kind === "failed") {
        hook.log("error", `${failure.message} The turn was allowed.`, source);
        continue;
      }

      const blocks = hook.hook.onTimeout === "block";
      hook.log(
        "warn",
        `${failureText(failure, hook.hook.timeout)} The turn was ${blocks ? "blocked" : "allowed"}.`,
        source,
      );

      const timedOut = yield* notice(
        hook,
        blocks ? "blocked" : "timed-out",
        blocks ? "It did not answer in time." : undefined,
      );

      if (blocks)
        return { action: "block", notices: [timedOut, ...notices] } satisfies AddonTurnDecision;
      notices.push(timedOut);
      continue;
    }

    const answer = decodeTurnAnswer(answered.success);

    if (Option.isNone(answer)) {
      hook.log(
        "error",
        'It must answer { action: "allow" | "block" | "rewrite" }. The turn was allowed.',
        source,
      );
      continue;
    }

    switch (answer.value.action) {
      case "allow":
        continue;
      case "rewrite":
        if (answer.value.prompt.trim() === "") {
          hook.log("error", "It rewrote the turn to empty text. The original was kept.", source);
          continue;
        }

        prompt = answer.value.prompt;
        notices.push(yield* notice(hook, "rewritten", undefined));
        continue;
      case "block": {
        const blocked = yield* notice(hook, "blocked", answer.value.reason);

        return { action: "block", notices: [blocked, ...notices] } satisfies AddonTurnDecision;
      }
    }
  }

  return { action: "allow", prompt, notices } satisfies AddonTurnDecision;
});
