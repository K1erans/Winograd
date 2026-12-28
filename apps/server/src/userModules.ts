// Loading a person's own module (a workflow file, an add-on) into the running server, again and
// again as it changes, with what it is handed as globals.
// @effect-diagnostics-next-line nodeBuiltinImport:off -- the CommonJS cache is cleared in the same tick as the import.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export class UserModuleLoadError extends Schema.TaggedError<UserModuleLoadError>()(
  "UserModuleLoadError",
  { module: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not load ${this.module}.`;
  }
}

export interface UserModuleLoad {
  /** Absolute. */
  readonly file: string;
  /** Distinct per load of this file; 0 is the first. */
  readonly load: number;
  /** Installed on `globalThis` inside the shared lock, just before the import. */
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- the API a caller hands user code; nothing here reads it back.
  readonly globals: () => Readonly<Record<string, unknown>>;
  readonly deadlineMs: number;
  /** Receives the local files the module imported or failed to find. */
  readonly imports?: Set<string>;
  readonly around?: <A>(importing: () => Promise<A>) => Promise<A>;
}

// What a module is handed are globals, which the whole process shares, so modules load one at a
// time. A load that was given up on still runs.
const loading = Semaphore.makeUnsafe(1);

const required = NodeModule.createRequire(import.meta.url);

// A load's `?n` reaches only the file itself, so a file it imports would keep its first version.
// Packages keep theirs: they do not change while the server runs.
let reloadingImports: NodeModule.ModuleHooks | undefined;

/** The local files each load imported or failed to find, by its `?n`, so a rescan sees a helper change. */
const importsOf = new Map<string, Set<string>>();

const reloadImports = () => {
  reloadingImports ??= NodeModule.registerHooks({
    resolve(specifier, context, next) {
      const load = context.parentURL?.startsWith("file:")
        ? /\?\d+$/.exec(context.parentURL)?.[0]
        : undefined;

      let resolved: ReturnType<typeof next>;

      try {
        resolved = next(specifier, context);
      } catch (error) {
        // A local file not created yet: kept with the rest, so creating it reaches the rescan.
        if (load !== undefined && /^\.{0,2}\//.test(specifier)) {
          importsOf.get(load)?.add(NodeURL.fileURLToPath(new URL(specifier, context.parentURL)));
        }

        throw error;
      }

      if (
        load === undefined ||
        !resolved.url.startsWith("file:") ||
        resolved.url.includes("?") ||
        resolved.url.includes("/node_modules/")
      ) {
        return resolved;
      }

      importsOf.get(load)?.add(NodeURL.fileURLToPath(resolved.url));

      return { ...resolved, url: resolved.url + load };
    },
  });
};

/** A file with no `import` or `export` loads as CommonJS, which Node keeps by path, not address. */
const forget = (file: string) => {
  delete required.cache[file];

  try {
    delete required.cache[NodeFS.realpathSync(file)];
  } catch {
    // Gone already, so nothing can be kept under its real path either.
  }
};

const late = Symbol("late");

const within = <A>(work: Promise<A>, ms: number): Promise<A | typeof late> => {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deadline = new Promise<typeof late>((resolve) => {
    // @effect-diagnostics-next-line globalTimers:off -- an import runs on real time, not a test clock.
    timer = setTimeout(resolve, ms, late);
  });

  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
};

const directly = <A>(importing: () => Promise<A>) => importing();

/** The module's default export (CommonJS normalised; undefined when it exports nothing). One load at a time across workflows and add-ons. */
export const importUserModule = Effect.fn("userModules.importUserModule")(function* (
  load: UserModuleLoad,
) {
  const path = yield* Path.Path;
  const file = path.resolve(load.file);
  const url = NodeURL.pathToFileURL(file).href + (load.load === 0 ? "" : `?${load.load}`);
  const key = `?${load.load}`;

  const loaded = yield* Effect.tryPromise({
    try: async () => {
      forget(file);
      reloadImports();
      importsOf.set(key, load.imports ?? new Set());

      try {
        Object.assign(globalThis, load.globals());

        // SAFETY: a module namespace is an object, and every field read here is optional and unknown.
        const importing = () =>
          import(url) as Promise<{ readonly default?: unknown; "module.exports"?: unknown }>;

        return await within((load.around ?? directly)(importing), load.deadlineMs);
      } finally {
        importsOf.delete(key);
        forget(file);
      }
    },
    catch: (cause) => new UserModuleLoadError({ module: load.file, cause }),
  }).pipe(loading.withPermits(1));

  if (loaded === late) {
    return yield* new UserModuleLoadError({
      module: load.file,
      cause: `It did not finish loading within ${load.deadlineMs / 1000} seconds. Something at the top of the file waits for good.`,
    });
  }

  // A file with no `import` or `export` loads as CommonJS, whose default is its `module.exports`:
  // an empty object unless the file set one, which says nothing about what it defines.
  const commonJs = "module.exports" in loaded;

  return commonJs && Predicate.isObject(loaded.default) && Object.keys(loaded.default).length === 0
    ? undefined
    : loaded.default;
});
