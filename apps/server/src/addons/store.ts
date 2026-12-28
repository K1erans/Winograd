// An add-on's key-value store: read synchronously from memory, mirrored to store.json when kept.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type { AddonStoreReader } from "./authoring.ts";

interface Entry {
  readonly value: Schema.Json;
  readonly persist: boolean;
  readonly expiresAt: number | undefined;
}

const StoreFile = Schema.Record(
  Schema.String,
  Schema.Struct({ value: Schema.Json, expiresAt: Schema.optionalKey(Schema.Number) }),
);

const decodeStoreFile = Schema.decodeUnknownOption(Schema.fromJsonString(StoreFile));
const encodeStoreFile = Schema.encodeEffect(Schema.fromJsonString(StoreFile));

export interface AddonStore {
  readonly reader: AddonStoreReader;
  readonly set: (
    key: string,
    value: Schema.Json,
    options: { readonly persist: boolean; readonly ttl: Duration.Duration | undefined },
  ) => Effect.Effect<void, PlatformError.PlatformError>;
  readonly delete: (key: string) => Effect.Effect<void, PlatformError.PlatformError>;
}

/**
 * The store kept in `directory`. `changed` runs after every write and expiry; expiry runs on the
 * clock, so a test clock drives it. Its timers live as long as `scope`.
 */
export const openAddonStore = Effect.fn("AddonStore.open")(function* (
  directory: string,
  changed: Effect.Effect<void>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const file = path.join(directory, "store.json");
  const entries = new Map<string, Entry>();
  const expiries = new Map<string, Fiber.Fiber<void>>();
  const writing = yield* Semaphore.make(1);
  const now = yield* Clock.currentTimeMillis;

  const saved = yield* fileSystem.readFileString(file).pipe(
    Effect.map(decodeStoreFile),
    Effect.orElseSucceed(() => undefined),
  );

  const persistNow = writing.withPermits(1)(
    Effect.gen(function* () {
      const kept: Record<string, { value: Schema.Json; expiresAt?: number }> = {};

      for (const [key, entry] of entries) {
        if (!entry.persist) continue;
        kept[key] =
          entry.expiresAt === undefined
            ? { value: entry.value }
            : { value: entry.value, expiresAt: entry.expiresAt };
      }

      yield* fileSystem.makeDirectory(directory, { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      yield* fileSystem.writeFileString(temporary, yield* Effect.orDie(encodeStoreFile(kept)));
      yield* fileSystem.rename(temporary, file);
    }),
  );

  const remove = Effect.fn("AddonStore.delete")(function* (key: string) {
    const entry = entries.get(key);

    if (entry === undefined) return;
    entries.delete(key);
    const expiry = expiries.get(key);
    expiries.delete(key);

    if (expiry) yield* Fiber.interrupt(expiry);

    if (entry.persist) yield* persistNow;
    yield* changed;
  });

  const expireAt = Effect.fn("AddonStore.expireAt")(function* (
    key: string,
    entry: Entry,
    at: number,
  ) {
    const wait = at - (yield* Clock.currentTimeMillis);
    yield* Effect.sleep(Duration.millis(Math.max(0, wait)));

    if (entries.get(key) !== entry) return;
    expiries.delete(key);
    yield* remove(key).pipe(Effect.ignore);
  }, Effect.forkIn(scope));

  for (const [key, { value, expiresAt }] of Object.entries(
    saved?._tag === "Some" ? saved.value : {},
  )) {
    if (expiresAt !== undefined && expiresAt <= now) continue;
    const entry = { value, persist: true, expiresAt };
    entries.set(key, entry);

    if (expiresAt !== undefined) expiries.set(key, yield* expireAt(key, entry, expiresAt));
  }

  const reader: AddonStoreReader = {
    // SAFETY: the caller names the type it stored; the store holds JSON it checked on the way in.
    get: <A>(key: string) => entries.get(key)?.value as A | undefined,
    list: (prefix = "") => [...entries.keys()].filter((key) => key.startsWith(prefix)).sort(),
  };

  const set: AddonStore["set"] = Effect.fn("AddonStore.set")(function* (key, value, options) {
    const previous = entries.get(key);

    const expiresAt =
      options.ttl === undefined
        ? undefined
        : (yield* Clock.currentTimeMillis) + Duration.toMillis(options.ttl);

    const entry: Entry = { value, persist: options.persist, expiresAt };
    entries.set(key, entry);

    const expiry = expiries.get(key);
    expiries.delete(key);

    if (expiry) yield* Fiber.interrupt(expiry);

    if (expiresAt !== undefined) expiries.set(key, yield* expireAt(key, entry, expiresAt));

    if (options.persist || previous?.persist) yield* persistNow;
    yield* changed;
  });

  return { reader, set, delete: remove } satisfies AddonStore;
});

export const isStoreKey = (key: unknown): key is string =>
  Predicate.isString(key) && key.length > 0 && key.length <= 512;
