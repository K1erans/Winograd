// Calling into add-on code: under a deadline, with what it gives back checked before use.
import { AddonEffect } from "@t3tools/contracts";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { AddonFunction } from "./definition.ts";

export type AddonCallFailure =
  | { readonly kind: "timeout" }
  | { readonly kind: "failed"; readonly message: string };

const MAX_MESSAGE = 500;

/** What add-on code threw, as text that is safe to show: its message, cut short. */
// Terminal colours, which some transform errors carry.
const ANSI_COLOUR = new RegExp(String.raw`\u001b\[[0-9;]*m`, "g");

export const thrownText = (cause: unknown): string => {
  const raw =
    cause instanceof Error
      ? cause.message || cause.name
      : Predicate.isString(cause)
        ? cause
        : String(cause);

  const text = raw.replace(ANSI_COLOUR, "").trim();

  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}…` : text;
};

const failed = (cause: unknown): AddonCallFailure => ({
  kind: "failed",
  message: thrownText(cause),
});

/**
 * Runs a handler that may return a value, a Promise or an Effect. A handler still running at the
 * deadline is abandoned; its Promise keeps going, so handlers should honour `ctx.signal`.
 */
export const callAddon = (
  fn: AddonFunction,
  args: ReadonlyArray<unknown>,
  deadline: Duration.Duration,
): Effect.Effect<unknown, AddonCallFailure> =>
  Effect.suspend((): Effect.Effect<unknown, AddonCallFailure> => {
    let returned: unknown;

    try {
      returned = fn(...args);
    } catch (thrown) {
      return Effect.fail(failed(thrown));
    }

    const running: Effect.Effect<unknown, AddonCallFailure> = Effect.isEffect(returned)
      ? // SAFETY: add-on code has only the injected Schema module, so its Effects need no services.
        // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off -- an add-on's Effect has no services to ask for.
        (returned as Effect.Effect<unknown, unknown>).pipe(Effect.mapError(failed))
      : Predicate.isPromiseLike(returned)
        ? Effect.tryPromise({ try: () => Promise.resolve(returned), catch: failed })
        : Effect.succeed(returned);

    return running.pipe(
      Effect.catchDefect((defect) => Effect.fail(failed(defect))),
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () => Effect.fail<AddonCallFailure>({ kind: "timeout" }),
      }),
    );
  });

/**
 * Runs one of the pure functions (`row`, `props`, `css`, `input`, `onSuccess`). It cannot be cut
 * off while it runs, so a slow one is turned down once it returns; one that never returns hangs
 * the server, which no in-process host can prevent.
 */
export const callPure = (
  fn: AddonFunction,
  args: ReadonlyArray<unknown>,
  budgetMs: number,
): Result.Result<unknown, string> => {
  const started = performance.now();
  let returned: unknown;

  try {
    returned = fn(...args);
  } catch (thrown) {
    return Result.fail(thrownText(thrown));
  }

  const took = performance.now() - started;

  if (Predicate.isPromiseLike(returned) || Effect.isEffect(returned)) {
    return Result.fail("It must return its result right away, not a Promise or an Effect.");
  }

  if (took > budgetMs) {
    return Result.fail(
      `It took ${Math.round(took)} ms, longer than the ${budgetMs} ms it is given.`,
    );
  }

  return Result.succeed(returned);
};

const MAX_JSON_DEPTH = 64;

/**
 * The value as JSON: plain objects, arrays, strings, finite numbers, booleans and null. A key
 * holding undefined is left out, and undefined alone is null, as JSON.stringify would have it.
 * Total: a cycle, a getter that throws or nesting past 64 levels is a failure, never a throw.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the parser: it turns what add-on code gave back into JSON.
export const toJson = (value: unknown, path = "result"): Result.Result<Schema.Json, string> => {
  const open = new Set<unknown>();

  /** Runs `read` for a container, unless it is too deep or one it is already inside. */
  const inside = (
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- an array or plain object from add-on code.
    item: unknown,
    at: string,
    depth: number,
    read: () => Result.Result<Schema.Json, string>,
  ): Result.Result<Schema.Json, string> => {
    if (depth >= MAX_JSON_DEPTH) {
      return Result.fail(`${at} is nested more than ${MAX_JSON_DEPTH} levels deep.`);
    }

    if (open.has(item)) return Result.fail(`${at} refers back to itself, which JSON cannot hold.`);
    open.add(item);

    try {
      return read();
    } finally {
      open.delete(item);
    }
  };

  const convert = (
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the parser's own recursion over add-on data.
    item: unknown,
    at: string,
    depth: number,
  ): Result.Result<Schema.Json, string> => {
    if (item === undefined || item === null) return Result.succeed(null);

    if (Predicate.isString(item) || Predicate.isBoolean(item)) return Result.succeed(item);

    if (Predicate.isNumber(item)) {
      return Number.isFinite(item)
        ? Result.succeed(item)
        : Result.fail(`${at} is ${item}, which is not JSON.`);
    }

    if (Array.isArray(item)) {
      return inside(item, at, depth, () => {
        const items: Array<Schema.Json> = [];

        for (const [index, element] of item.entries()) {
          const json = convert(element, `${at}[${index}]`, depth + 1);

          if (Result.isFailure(json)) return json;
          items.push(json.success);
        }

        return Result.succeed(items);
      });
    }

    if (
      Predicate.isObject(item) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(item))
    ) {
      return inside(item, at, depth, () => {
        const object: Record<string, Schema.Json> = {};

        for (const [key, element] of Object.entries(item)) {
          if (element === undefined) continue;
          const json = convert(element, `${at}.${key}`, depth + 1);

          if (Result.isFailure(json)) return json;
          object[key] = json.success;
        }

        return Result.succeed(object);
      });
    }

    const kind = Object.prototype.toString.call(item).slice(8, -1);

    return Result.fail(`${at} is not plain data (${kind}). Return JSON values only.`);
  };

  try {
    return convert(value, path, 0);
  } catch (thrown) {
    return Result.fail(`${path} could not be read: ${thrownText(thrown)}`);
  }
};

const decodeEffect = Schema.decodeUnknownResult(AddonEffect);

/** A UI effect from add-on code, or why it cannot be one. Links open only over http(s). */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- the parser: it turns what add-on code gave back into an effect.
export const toAddonEffect = (value: unknown): Result.Result<AddonEffect, string> =>
  Result.mapError(
    Result.flatMap(toJson(value, "effect"), decodeEffect),
    () => "It is not a UI effect: copy, toast, openView or openExternal.",
  ).pipe(
    Result.flatMap((effect) =>
      effect.kind === "openExternal" && !isHttpUrl(effect.url)
        ? Result.fail("openExternal takes an http or https address.")
        : Result.succeed(effect),
    ),
  );

export const isHttpUrl = (text: string): boolean => {
  try {
    return ["http:", "https:"].includes(new URL(text).protocol);
  } catch {
    return false;
  }
};
