// The add-ons the host holds while it is on: their files, saved state, running versions and logs.
// Every change goes through one lock and ends in `publish`, which re-derives what clients see.
import {
  type AddonAvailability,
  type AddonChangeResult,
  AddonId,
  type AddonLogLine,
  AddonRequestError,
  type AddonSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { watchDirectoryPath } from "../watchDirectoryReplacements.ts";
import { AddonBridge, type AddonEvent, type AddonThread } from "./AddonBridge.ts";
import type { AddonProviderDriver } from "./AddonHost.ts";
import type { AddonContext, AddonRenderInput, AddonSettingsValues } from "./authoring.ts";
import { addonContext, type AddonLogLevel, type AddonPorts } from "./context.ts";
import { writeAddonDeclarations } from "./declarations.ts";
import type { AddonDefinition } from "./definition.ts";
import {
  type AddonProblem,
  type AddonView,
  deriveCss,
  deriveSnapshot,
  EMPTY_SNAPSHOT,
  loadState,
  settingProblem,
  settingsValues,
} from "./derive.ts";
import {
  isAddonFileName,
  loadAddonFile,
  readAddonState,
  sourceVersion,
  trialAddonSource,
  writeAddonState,
} from "./files.ts";
import { type AddonStore, openAddonStore } from "./store.ts";
import { observeAddonEvents, runSchedule } from "./triggers.ts";

interface Running {
  readonly controller: AbortController;
  readonly scope: Scope.Closeable;
  readonly observer: { readonly offer: (event: AddonEvent) => Effect.Effect<void> } | undefined;
}

export interface AddonEntry {
  readonly id: AddonId;
  readonly file: string;
  readonly dataDir: string;
  readonly store: AddonStore;
  readonly storeScope: Scope.Closeable;
  readonly logs: Array<AddonLogLine>;
  enabled: boolean;
  stored: Readonly<Record<string, Schema.Json>>;
  secretsSet: ReadonlySet<string>;
  /** The last version that loaded; it keeps running while a later edit is broken. */
  definition: AddonDefinition | undefined;
  version: string | undefined;
  problem: AddonProblem | undefined;
  running: Running | undefined;
  css: string | undefined;
  /** The source last tried, so an event that changed nothing loads nothing. */
  tried: string | undefined;
}

const MAX_LOG_LINES = 200;
const isAddonId = Schema.is(AddonId);
const RELOAD_SETTLE = Duration.millis(100);

export const requestError = (reason: AddonRequestError["reason"], message: string) =>
  new AddonRequestError({ reason, message });

export const openAddonRegistry = Effect.fn("AddonRegistry.open")(function* (options: {
  readonly addonsDir: string;
  readonly addonsDataDir: string;
  readonly ports: AddonPorts;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const bridge = yield* AddonBridge;
  const { addonsDir, addonsDataDir, ports } = options;

  const lock = yield* Semaphore.make(1);
  const entries = new Map<AddonId, AddonEntry>();
  let availability: AddonAvailability | undefined;
  let session: Scope.Closeable | undefined;
  const directoryMissing = yield* Ref.make(false);

  const snapshotRef = yield* SubscriptionRef.make<AddonSnapshot>(EMPTY_SNAPSHOT("off-by-setting"));
  const revision = yield* SubscriptionRef.make(0);
  const providersRef = yield* SubscriptionRef.make<ReadonlyArray<AddonProviderDriver>>([]);
  let providersKey = "";

  const fileOf = (id: string) => path.join(addonsDir, `${id}.ts`);
  const sorted = () => [...entries.values()].sort((left, right) => left.id.localeCompare(right.id));

  const log = (entry: AddonEntry, level: AddonLogLevel, message: string, source: string) => {
    const last = entry.logs.at(-1);

    if (last && last.level === level && last.message === message && last.source === source) return;
    entry.logs.push({ at: DateTime.formatIso(DateTime.nowUnsafe()), level, message, source });

    if (entry.logs.length > MAX_LOG_LINES) entry.logs.splice(0, entry.logs.length - MAX_LOG_LINES);
  };

  const settingsOf = (entry: AddonEntry): AddonSettingsValues =>
    settingsValues(entry.definition, entry.stored);

  const renderInput = (entry: AddonEntry, thread?: AddonThread): AddonRenderInput => {
    const input = { store: entry.store.reader, settings: settingsOf(entry) };

    return thread === undefined ? input : { ...input, thread };
  };

  const aborted = AbortSignal.abort();

  const context = (entry: AddonEntry, source: string): AddonContext =>
    addonContext(
      {
        addonId: entry.id,
        source,
        signal: entry.running?.controller.signal ?? aborted,
        settings: () => settingsOf(entry),
        secretKeys: new Set(
          (entry.definition?.settings ?? []).flatMap(({ key, field }) =>
            field.kind === "secret" ? [key] : [],
          ),
        ),
        store: entry.store,
        log: (level, message, from) => log(entry, level, message, from),
      },
      ports,
    );

  const viewOf = (entry: AddonEntry): AddonView => ({
    id: entry.id,
    file: entry.file,
    enabled: entry.enabled,
    definition: entry.definition,
    version: entry.version,
    problem: entry.problem,
    active: entry.running !== undefined,
    css: entry.css,
    settings: settingsOf(entry),
    secretsSet: entry.secretsSet,
  });

  const activeEntries = () =>
    sorted().flatMap((entry) =>
      entry.running && entry.definition ? [{ entry, definition: entry.definition }] : [],
    );

  const refreshCss = (entry: AddonEntry) => {
    const css = entry.running ? entry.definition?.css : undefined;
    const outcome = css && deriveCss(css, renderInput(entry));

    entry.css = outcome?.kind === "css" ? outcome.css : undefined;

    if (outcome?.kind === "dropped")
      log(entry, "error", `The CSS was left out: ${outcome.reason}`, "css");

    if (outcome?.kind === "css" && outcome.trimmed) {
      log(entry, "warn", "Declarations that load files from elsewhere were left out.", "css");
    }
  };

  const bump = SubscriptionRef.update(revision, (count) => count + 1);

  const publish = Effect.suspend(() => {
    const next = deriveSnapshot(availability ?? "off-by-setting", sorted().map(viewOf));

    const drivers = activeEntries().flatMap(({ entry, definition }) =>
      definition.providers.map((provider): AddonProviderDriver => ({
        addonId: entry.id,
        id: provider.id,
        label: provider.label,
        runtimeEnforcement: provider.runtimeEnforcement,
        createAdapter: () => provider.createAdapter(context(entry, `provider:${provider.id}`)),
      })),
    );

    const key = activeEntries()
      .filter(({ definition }) => definition.providers.length > 0)
      .map(({ entry }) => `${entry.id}@${entry.version}`)
      .join(",");

    return Effect.all([
      Equal.equals(next, SubscriptionRef.getUnsafe(snapshotRef))
        ? Effect.void
        : SubscriptionRef.set(snapshotRef, next),
      key === providersKey
        ? Effect.void
        : Effect.suspend(() => {
            providersKey = key;

            return SubscriptionRef.set(providersRef, drivers);
          }),
      bump,
    ]);
  });

  const storeChanged = (id: AddonId) =>
    Effect.suspend(() => {
      const entry = entries.get(id);

      if (entry === undefined) return Effect.void;
      refreshCss(entry);

      return publish;
    });

  const io = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const withIo = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    Effect.provide(effect, io);

  const secretName = (id: AddonId, key: string) => `addon:${id}:${key}`;

  const secretKeys = (definition: AddonDefinition | undefined) =>
    (definition?.settings ?? []).flatMap(({ key, field }) =>
      field.kind === "secret" ? [key] : [],
    );

  /** Every secret stored for the add-on, whether or not the source it last loaded declares it. */
  const storedSecretNames = (entry: AddonEntry) => {
    const declared = secretKeys(entry.definition).map((key) => secretName(entry.id, key));
    const directory = secretStore.directory;

    if (directory === undefined) return Effect.succeed(declared);

    // ServerSecretStore keeps each secret as `<name>.bin`, as the CLI's remove also reads them.
    return fileSystem.readDirectory(directory).pipe(
      Effect.map((names) => [
        ...new Set([
          ...declared,
          ...names.flatMap((name) =>
            name.startsWith(`addon:${entry.id}:`) && name.endsWith(".bin")
              ? [name.slice(0, -4)]
              : [],
          ),
        ]),
      ]),
      Effect.orElseSucceed(() => declared),
    );
  };

  const refreshSecrets = (entry: AddonEntry) =>
    Effect.forEach(secretKeys(entry.definition), (key) =>
      secretStore.get(secretName(entry.id, key)).pipe(
        Effect.map((value) => (Option.isSome(value) && value.value.byteLength > 0 ? [key] : [])),
        Effect.orElseSucceed(() => []),
      ),
    ).pipe(
      Effect.map((found) => {
        entry.secretsSet = new Set(found.flat());
      }),
    );

  const openEntry = Effect.fn("AddonRegistry.openEntry")(function* (
    id: AddonId,
    within: Scope.Scope,
  ) {
    const dataDir = path.join(addonsDataDir, id);
    const state = yield* withIo(readAddonState(dataDir));
    const storeScope = yield* Scope.fork(within);

    const store = yield* withIo(
      openAddonStore(dataDir, storeChanged(id)).pipe(
        Effect.provideService(Scope.Scope, storeScope),
      ),
    );

    const entry: AddonEntry = {
      id,
      file: fileOf(id),
      dataDir,
      store,
      storeScope,
      logs: [],
      enabled: state.enabled,
      stored: state.settings,
      secretsSet: new Set(),
      definition: undefined,
      version: undefined,
      problem: undefined,
      running: undefined,
      css: undefined,
      tried: undefined,
    };

    entries.set(id, entry);

    return entry;
  });

  const stop = Effect.fn("AddonRegistry.stop")(function* (entry: AddonEntry) {
    const running = entry.running;

    if (running === undefined) return;
    entry.running = undefined;
    entry.css = undefined;
    running.controller.abort();
    yield* Scope.close(running.scope, Exit.void);
  });

  const start = Effect.fn("AddonRegistry.start")(function* (
    entry: AddonEntry,
    within: Scope.Scope,
  ) {
    const definition = entry.definition;

    if (definition === undefined || !entry.enabled || entry.running) return;

    const scope = yield* Scope.fork(within);

    const entryLog = (level: AddonLogLevel, message: string, source: string) =>
      log(entry, level, message, source);

    const observer = definition.onEvent
      ? yield* observeAddonEvents(
          definition.onEvent,
          () => context(entry, "hook:onEvent"),
          entryLog,
        ).pipe(Effect.provideService(Scope.Scope, scope))
      : undefined;

    // @effect-diagnostics-next-line abortControllerInEffect:off -- add-on code is handed a plain AbortSignal, which outlives any one fiber.
    entry.running = { controller: new AbortController(), scope, observer };

    for (const schedule of definition.schedules) {
      yield* runSchedule(schedule, () => context(entry, `schedule:${schedule.id}`), entryLog).pipe(
        Effect.forkIn(scope),
      );
    }

    refreshCss(entry);
  });

  /** Callers hold the lock and the host is on. */
  const load = Effect.fn("AddonRegistry.load")(function* (
    id: AddonId,
    within: Scope.Scope,
    force: boolean,
  ) {
    const file = fileOf(id);
    const source = yield* fileSystem.readFileString(file).pipe(Effect.option);
    const entry = entries.get(id) ?? (yield* openEntry(id, within));

    if (Option.isNone(source)) return entry;

    if (!entry.enabled) {
      entry.tried = undefined;

      return entry;
    }

    const hash = sourceVersion(source.value);

    if (!force && entry.tried === hash) return entry;
    entry.tried = hash;

    const outcome = yield* Effect.result(withIo(loadAddonFile(file, id)));

    if (Result.isFailure(outcome)) {
      entry.problem = outcome.failure;
      log(entry, "error", outcome.failure.message, "load");

      return entry;
    }

    yield* stop(entry);
    entry.definition = outcome.success;
    entry.version = hash;
    entry.problem = undefined;
    yield* refreshSecrets(entry);
    yield* start(entry, within);
    log(entry, "info", `Version ${hash} is running.`, "load");

    for (const warning of outcome.success.warnings) log(entry, "error", warning, "load");

    return entry;
  });

  const withdraw = Effect.fn("AddonRegistry.withdraw")(function* (entry: AddonEntry) {
    yield* stop(entry);
    entries.delete(entry.id);
    yield* Scope.close(entry.storeScope, Exit.void);
  });

  /** Callers hold the lock and the host is on. */
  const rescan = Effect.fn("AddonRegistry.rescan")(function* (within: Scope.Scope) {
    const names = yield* fileSystem
      .readDirectory(addonsDir)
      .pipe(Effect.catch(() => Ref.set(directoryMissing, true).pipe(Effect.as([]))));

    const ids = new Set<AddonId>();

    for (const name of names.filter(isAddonFileName)) {
      const id = name.slice(0, -3);

      if (isAddonId(id)) ids.add(id);
      else
        yield* Effect.logWarning(
          `Skipped ${name} in the add-ons folder: its name is not an add-on id.`,
        );
    }

    for (const entry of Array.from(entries.values()))
      if (!ids.has(entry.id)) yield* withdraw(entry);

    for (const id of [...ids].sort()) {
      yield* load(id, within, false);
      yield* publish;
    }

    yield* publish;
  });

  const watch = (within: Scope.Scope) => {
    const watchFolder = Stream.unwrap(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const markReady = () => Deferred.doneUnsafe(ready, Exit.void);

        const events = fileSystem
          .watch(addonsDir, { onReady: markReady })
          .pipe(
            Stream.as(undefined),
            Stream.ignoreCause({ log: true }),
            Stream.ensuring(Effect.sync(markReady)),
          );

        return Stream.merge(events, Stream.fromEffect(Deferred.await(ready)));
      }),
    );

    return watchDirectoryPath(addonsDir, watchFolder, Ref.getAndSet(directoryMissing, false)).pipe(
      // A save emits several events, and fs.watch can fire before content is flushed.
      Stream.debounce(RELOAD_SETTLE),
      Stream.runForEach(() =>
        lock
          .withPermits(1)(rescan(within))
          .pipe(Effect.ignoreCause({ log: true })),
      ),
      withIo,
      Effect.forkIn(within),
    );
  };

  /** Callers hold the lock and the host is on. Applies an enable/disable written by `t3 addons`. */
  const resyncStates = Effect.fn("AddonRegistry.resyncStates")(function* (within: Scope.Scope) {
    for (const entry of sorted()) {
      const { enabled } = yield* withIo(readAddonState(entry.dataDir));

      if (enabled === entry.enabled) continue;
      entry.enabled = enabled;

      if (enabled) yield* load(entry.id, within, true);
      else yield* stop(entry);
    }

    yield* publish;
  });

  const watchStates = Effect.fn("AddonRegistry.watchStates")(function* (within: Scope.Scope) {
    const ready = yield* Deferred.make<void>();
    const markReady = () => Deferred.doneUnsafe(ready, Exit.void);

    yield* fileSystem.watch(addonsDataDir, { recursive: true, onReady: markReady }).pipe(
      Stream.filter((event) => path.basename(event.path) === "state.json"),
      Stream.ignoreCause({ log: true }),
      Stream.ensuring(Effect.sync(markReady)),
      Stream.debounce(RELOAD_SETTLE),
      Stream.runForEach(() =>
        lock
          .withPermits(1)(resyncStates(within))
          .pipe(Effect.ignoreCause({ log: true })),
      ),
      Effect.forkIn(within),
    );
    yield* Deferred.await(ready);
  });

  const switchOn = Effect.gen(function* () {
    const within = yield* Scope.make("sequential");
    session = within;
    yield* fileSystem
      .makeDirectory(addonsDir, { recursive: true })
      .pipe(Effect.ignoreCause({ log: true }));
    yield* withIo(writeAddonDeclarations(addonsDir)).pipe(Effect.ignoreCause({ log: true }));
    yield* fileSystem
      .makeDirectory(addonsDataDir, { recursive: true })
      .pipe(Effect.ignoreCause({ log: true }));
    yield* rescan(within);
    yield* watch(within);
    yield* watchStates(within);
    yield* bridge.events.pipe(
      Stream.runForEach((event) =>
        Effect.forEach(sorted(), (entry) => entry.running?.observer?.offer(event) ?? Effect.void, {
          discard: true,
        }),
      ),
      Effect.forkIn(within),
    );
  });

  const switchOff = Effect.gen(function* () {
    for (const entry of Array.from(entries.values())) yield* withdraw(entry);
    const within = session;
    session = undefined;

    if (within) yield* Scope.close(within, Exit.void);
  });

  /** Turns the host on or off; off withdraws every add-on and stops watching. */
  const turn = (next: AddonAvailability) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (next === availability) return;
        const wasOn = availability === "on";
        availability = next;

        if (wasOn) yield* switchOff;

        // Clients see "on" while the files load, not the off state they would act on.
        yield* publish;

        if (next === "on") yield* switchOn;
        yield* publish;
      }),
    );

  const off = (): AddonChangeResult => ({ ok: false, message: "Add-ons are off." });

  const changed = (entry: AddonEntry): AddonChangeResult => ({
    ok: true,
    id: entry.id,
    state: loadState(viewOf(entry)),
  });

  /** Runs `change` under the lock while the host is on; anything it fails with is a refusal. */
  const changing = (
    change: (within: Scope.Scope) => Effect.Effect<AddonChangeResult, AddonChangeResult>,
  ): Effect.Effect<AddonChangeResult> =>
    lock.withPermits(1)(
      Effect.suspend(() => {
        const within = session;

        if (availability !== "on" || within === undefined) return Effect.succeed(off());

        return change(within).pipe(
          Effect.catch((refusal) => Effect.succeed(refusal)),
          Effect.tap(() => publish),
        );
      }),
    );

  const refuse = (message: string, line?: number) =>
    Effect.fail<AddonChangeResult>(
      line === undefined ? { ok: false, message } : { ok: false, message, line },
    );

  const trial = (source: string, expectedId: string | undefined) =>
    withIo(trialAddonSource(source, expectedId)).pipe(
      Effect.catch((problem) => refuse(problem.message, problem.line)),
    );

  const put = Effect.fn("AddonRegistry.put")(function* (
    id: AddonId,
    source: string,
    within: Scope.Scope,
  ) {
    yield* fileSystem
      .writeFileString(fileOf(id), source)
      .pipe(Effect.catch(() => refuse("Could not write the add-on file.")));

    return changed(yield* load(id, within, true));
  });

  const install = Effect.fn("AddonHost.install")(function* (source: string) {
    return yield* changing((within) =>
      Effect.gen(function* () {
        const definition = yield* trial(source, undefined);
        const id = definition.id;

        if (
          entries.has(id) ||
          (yield* fileSystem.exists(fileOf(id)).pipe(Effect.orElseSucceed(() => false)))
        ) {
          return yield* refuse(
            `An add-on with the id "${id}" is installed already. Update it instead.`,
          );
        }

        // An add-on installed again keeps the settings it had, and starts enabled.
        const dataDir = path.join(addonsDataDir, id);
        const { settings } = yield* withIo(readAddonState(dataDir));
        yield* withIo(writeAddonState(dataDir, { enabled: true, settings })).pipe(
          Effect.catch(() => refuse("Could not save the add-on's state.")),
        );

        return yield* put(id, source, within);
      }),
    );
  });

  const update = Effect.fn("AddonHost.update")(function* (id: AddonId, source: string) {
    return yield* changing((within) =>
      Effect.gen(function* () {
        if (!entries.has(id)) return yield* refuse(`There is no add-on "${id}".`);
        yield* trial(source, id);

        return yield* put(id, source, within);
      }),
    );
  });

  const remove = Effect.fn("AddonHost.remove")(function* (
    id: AddonId,
    options: { readonly deleteData: boolean },
  ) {
    return yield* changing(() =>
      Effect.gen(function* () {
        const entry = entries.get(id);

        if (entry === undefined) return yield* refuse(`There is no add-on "${id}".`);

        yield* withdraw(entry);
        yield* fileSystem.remove(entry.file).pipe(Effect.ignore);

        if (options.deleteData) {
          yield* fileSystem.remove(entry.dataDir, { recursive: true }).pipe(Effect.ignore);
          yield* Effect.forEach(
            yield* storedSecretNames(entry),
            (name) => secretStore.remove(name).pipe(Effect.ignore),
            { discard: true },
          );
        }

        return { ok: true, id, state: { status: "disabled" } } satisfies AddonChangeResult;
      }),
    );
  });

  const setEnabled = Effect.fn("AddonHost.setEnabled")(function* (id: AddonId, enabled: boolean) {
    return yield* changing((within) =>
      Effect.gen(function* () {
        const entry = entries.get(id);

        if (entry === undefined) return yield* refuse(`There is no add-on "${id}".`);

        entry.enabled = enabled;
        yield* withIo(
          writeAddonState(entry.dataDir, { enabled: entry.enabled, settings: entry.stored }),
        ).pipe(Effect.catch(() => refuse("Could not save the add-on's state.")));

        if (enabled) yield* load(id, within, true);
        else yield* stop(entry);

        return changed(entry);
      }),
    );
  });

  const setSettings = Effect.fn("AddonHost.setSettings")(function* (
    id: AddonId,
    values: Readonly<Record<string, Schema.Json>>,
    secrets: Readonly<Record<string, string | null>> = {},
  ) {
    return yield* changing(() =>
      Effect.gen(function* () {
        const entry = entries.get(id);

        if (entry === undefined) return yield* refuse(`There is no add-on "${id}".`);

        const fields = new Map(
          (entry.definition?.settings ?? []).map(({ key, field }) => [key, field]),
        );

        for (const [key, value] of Object.entries(values)) {
          const field = fields.get(key);

          if (field === undefined) return yield* refuse(`There is no setting "${key}".`);
          const problem = settingProblem(key, field, value);

          if (problem !== undefined) return yield* refuse(problem);
        }

        for (const key of Object.keys(secrets)) {
          if (fields.get(key)?.kind !== "secret")
            return yield* refuse(`There is no secret setting "${key}".`);
        }

        entry.stored = { ...entry.stored, ...values };
        yield* withIo(
          writeAddonState(entry.dataDir, { enabled: entry.enabled, settings: entry.stored }),
        ).pipe(Effect.catch(() => refuse("Could not save the settings.")));

        for (const [key, value] of Object.entries(secrets)) {
          const name = secretName(id, key);
          yield* (
            value === null || value === ""
              ? secretStore.remove(name)
              : secretStore.set(name, new TextEncoder().encode(value))
          ).pipe(Effect.catch(() => refuse(`Could not save the secret "${key}".`)));
        }

        yield* refreshSecrets(entry);
        refreshCss(entry);

        return changed(entry);
      }),
    );
  });

  /** The add-on, when the host is on and it is running. */
  const active = (addonId: AddonId) =>
    Effect.suspend(() => {
      if (availability !== "on") return Effect.fail(requestError("off", "Add-ons are off."));

      const entry = entries.get(addonId);

      if (entry === undefined) {
        return Effect.fail(requestError("not-found", `There is no add-on "${addonId}".`));
      }

      return entry.running && entry.definition
        ? Effect.succeed({ entry, definition: entry.definition })
        : Effect.fail(requestError("inactive", `The add-on "${addonId}" is not active.`));
    });

  return {
    active,
    turn,
    get: (id: AddonId) => entries.get(id),
    activeEntries,
    context,
    renderInput,
    settingsOf,
    log,
    fileOf,
    bump,
    revisions: SubscriptionRef.changes(revision),
    snapshots: SubscriptionRef.changes(snapshotRef),
    providers: SubscriptionRef.changes(providersRef),
    install,
    update,
    remove,
    setEnabled,
    setSettings,
  };
});

export type AddonRegistry = Effect.Success<ReturnType<typeof openAddonRegistry>>;
