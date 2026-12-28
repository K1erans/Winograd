// An add-on's files: its source, loaded into the server, and its saved state.
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { importUserModule, type UserModuleLoadError } from "../userModules.ts";
import { parseAddonDefinition } from "./definition.ts";
import type { AddonProblem } from "./derive.ts";
import { thrownText } from "./invoke.ts";

// SAFETY: only userModules.ts installs T3, always as an object of API members.
const installedT3 = () => (globalThis as { T3?: object }).T3;

const LOAD_DEADLINE_MS = 10_000;
const MAX_SOURCE_CHARS = 1_000_000;

// Node keeps an imported module by its address for the life of the process, so every load of an
// add-on file asks for a new one, also across hosts in one process (tests, off and on again).
let loads = 0;

/** What a running version is called: a short hash of its source. */
export const sourceVersion = (source: string) =>
  (Hash.string(source) >>> 0).toString(16).padStart(8, "0");

export const isAddonFileName = (name: string) =>
  name.endsWith(".ts") && !name.endsWith(".d.ts") && !name.startsWith(".");

const lineIn = (cause: unknown, fileName: string): number | undefined => {
  const stack = cause instanceof Error ? `${cause.stack ?? ""}\n${cause.message}` : "";
  // Node names the place as `…/name.ts:12` or `…/name.ts?3:12:5`.
  const at = stack.split(fileName).find((rest) => /^(\?\d+)?:\d+/.test(rest));

  return at === undefined ? undefined : Number(/^(?:\?\d+)?:(\d+)/.exec(at)?.[1]);
};

const problemOf = (error: UserModuleLoadError, fileName: string): AddonProblem => {
  const cause = error.cause;

  const parse =
    cause instanceof SyntaxError ||
    (Predicate.hasProperty(cause, "code") && cause.code === "ERR_INVALID_TYPESCRIPT_SYNTAX");

  const line = lineIn(cause, fileName);
  const problem: AddonProblem = { phase: parse ? "parse" : "load", message: thrownText(cause) };

  return line === undefined ? problem : { ...problem, line };
};

/** Imports a file and reads the add-on it defines, which must be named `expectedId` if given. */
export const loadAddonFile = Effect.fn("AddonHost.loadFile")(function* (
  file: string,
  expectedId: string | undefined,
) {
  const path = yield* Path.Path;
  const made = new WeakSet<WeakKey>();

  const addon = <Definition extends WeakKey>(definition: Definition) => {
    made.add(definition);

    return definition;
  };

  loads += 1;

  const exported = yield* importUserModule({
    file,
    load: loads,
    // Workflows read the global T3 when they run, so an add-on load adds to it rather than replacing it.
    globals: () => ({ T3: { ...installedT3(), addon }, Schema }),
    deadlineMs: LOAD_DEADLINE_MS,
  }).pipe(Effect.mapError((error) => problemOf(error, path.basename(file))));

  if (!Predicate.isObject(exported) || !made.has(exported)) {
    return yield* Effect.fail<AddonProblem>({
      phase: "load",
      message: "The file must end with `export default T3.addon({ ... })`.",
    });
  }

  const parsed = parseAddonDefinition(exported, expectedId);

  return Result.isSuccess(parsed)
    ? parsed.success
    : yield* Effect.fail<AddonProblem>({ phase: "parse", message: parsed.failure });
});

/** Loads a source on its own, outside the add-ons folder, to see whether it would load there. */
export const trialAddonSource = Effect.fn("AddonHost.trialSource")(function* (
  source: string,
  expectedId: string | undefined,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (source.length > MAX_SOURCE_CHARS) {
    return yield* Effect.fail<AddonProblem>({
      phase: "load",
      message: `The source is longer than ${MAX_SOURCE_CHARS} characters.`,
    });
  }

  const staged = Effect.gen(function* () {
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-addon-" });
    const file = path.join(directory, `${expectedId ?? "addon"}.ts`);
    yield* fileSystem.writeFileString(file, source);

    return file;
  });

  const file = yield* staged.pipe(
    Effect.mapError((): AddonProblem => ({
      phase: "load",
      message: "Could not stage the source.",
    })),
  );

  return yield* loadAddonFile(file, expectedId);
}, Effect.scoped);

const AddonStateFile = Schema.Struct({
  enabled: Schema.Boolean,
  settings: Schema.Record(Schema.String, Schema.Json),
});

export type AddonState = typeof AddonStateFile.Type;

const decodeStateFile = Schema.decodeUnknownOption(Schema.fromJsonString(AddonStateFile));
const encodeStateFile = Schema.encodeEffect(fromJsonStringPretty(AddonStateFile));

/** A new add-on, or one whose state cannot be read, is enabled with no settings. */
export const readAddonState = Effect.fn("AddonHost.readState")(function* (dataDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fresh: AddonState = { enabled: true, settings: {} };

  const text = yield* fileSystem
    .readFileString(path.join(dataDir, "state.json"))
    .pipe(Effect.option);

  return Option.getOrElse(Option.flatMap(text, decodeStateFile), () => fresh);
});

export const writeAddonState = Effect.fn("AddonHost.writeState")(function* (
  dataDir: string,
  state: AddonState,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dataDir, "state.json");
  const temporary = `${file}.${process.pid}.tmp`;

  yield* fileSystem.makeDirectory(dataDir, { recursive: true });
  yield* fileSystem.writeFileString(temporary, yield* encodeStateFile(state));
  yield* fileSystem.rename(temporary, file);
});
