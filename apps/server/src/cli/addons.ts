// Works on the add-on files directly, so it recovers an install whose UI is unusable.
import { AddonId } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { isAddonFileName, readAddonState, writeAddonState } from "../addons/files.ts";
import { baseDirFlag } from "./config.ts";
import { resolveCliStatePaths } from "./theme.ts";

export class AddonCliError extends Schema.TaggedError<AddonCliError>()("AddonCliError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const isAddonId = Schema.is(AddonId);

const idArgument = Argument.String("id").pipe(Argument.withDescription("Add-on id."));

const addonPaths = Effect.fn("cli.addons.paths")(function* (baseDir: Option.Option<string>) {
  const paths = yield* resolveCliStatePaths(baseDir);

  return {
    addonsDir: paths.addonsDir,
    addonsDataDir: paths.addonsDataDir,
    secretsDir: paths.secretsDir,
  };
});

/** The id of an add-on file that exists, or a usage error. */
const existingAddon = Effect.fn("cli.addons.existing")(function* (
  addonsDir: string,
  rawId: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = rawId.trim();

  if (!isAddonId(id)) {
    return yield* new AddonCliError({
      detail: `"${rawId}" is not an add-on id: lowercase letters, digits and dashes, up to 63.`,
    });
  }

  const file = path.join(addonsDir, `${id}.ts`);

  if (!(yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* new AddonCliError({ detail: `There is no add-on "${id}" in ${addonsDir}.` });
  }

  return { id, file };
});

const listIds = Effect.fn("cli.addons.listIds")(function* (addonsDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const names = yield* fileSystem.readDirectory(addonsDir).pipe(Effect.orElseSucceed(() => []));

  return names
    .filter(isAddonFileName)
    .map((name) => name.slice(0, -".ts".length))
    .filter(isAddonId)
    .toSorted();
});

const listCommand = Command.make("list", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("List installed add-ons and whether each is enabled."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { addonsDir, addonsDataDir } = yield* addonPaths(flags.baseDir);
      const ids = yield* listIds(addonsDir);

      if (ids.length === 0) return yield* Console.log(`No add-ons in ${addonsDir}.`);

      for (const id of ids) {
        const state = yield* readAddonState(path.join(addonsDataDir, id));
        yield* Console.log(`${id}  ${state.enabled ? "enabled" : "disabled"}`);
      }
    }),
  ),
);

const setEnabled = (enabled: boolean) =>
  Command.make(enabled ? "enable" : "disable", { baseDir: baseDirFlag, id: idArgument }).pipe(
    Command.withDescription(
      enabled ? "Enable an add-on." : "Disable an add-on without removing it.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { addonsDir, addonsDataDir } = yield* addonPaths(flags.baseDir);
        const { id } = yield* existingAddon(addonsDir, flags.id);
        const dataDir = path.join(addonsDataDir, id);
        const state = yield* readAddonState(dataDir);
        yield* writeAddonState(dataDir, { ...state, enabled }).pipe(
          Effect.mapError(
            (cause) => new AddonCliError({ detail: `Could not save ${dataDir}: ${cause.message}` }),
          ),
        );
        yield* Console.log(
          `${enabled ? "Enabled" : "Disabled"} ${id}. A running server applies it at once.`,
        );
      }),
    ),
  );

const removeCommand = Command.make("remove", {
  baseDir: baseDirFlag,
  id: idArgument,
  deleteData: Flag.Boolean("delete-data").pipe(
    Flag.withDescription("Also delete the add-on's settings, store and secrets."),
  ),
}).pipe(
  Command.withDescription("Remove an add-on's file; a running server withdraws it."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { addonsDir, addonsDataDir, secretsDir } = yield* addonPaths(flags.baseDir);
      const { id, file } = yield* existingAddon(addonsDir, flags.id);

      const failed = (cause: { readonly message: string }) =>
        new AddonCliError({ detail: `Could not remove ${id}: ${cause.message}` });

      yield* fileSystem.remove(file).pipe(Effect.mapError(failed));

      if (flags.deleteData) {
        yield* fileSystem
          .remove(path.join(addonsDataDir, id), { recursive: true, force: true })
          .pipe(Effect.mapError(failed));

        // ServerSecretStore keeps each secret as `<name>.bin`; an add-on's are named `addon:<id>:<key>`.
        const secrets = (yield* fileSystem
          .readDirectory(secretsDir)
          .pipe(Effect.orElseSucceed(() => []))).filter(
          (name) => name.startsWith(`addon:${id}:`) && name.endsWith(".bin"),
        );

        yield* Effect.forEach(
          secrets,
          (name) => fileSystem.remove(path.join(secretsDir, name)).pipe(Effect.mapError(failed)),
          { discard: true },
        );
      }

      yield* Console.log(`Removed ${id}${flags.deleteData ? " and its data" : ""}.`);
    }),
  ),
);

export const addonsCommand = Command.make("addons").pipe(
  Command.withDescription("List, enable, disable and remove add-ons, with or without a server."),
  Command.withSubcommands([listCommand, setEnabled(true), setEnabled(false), removeCommand]),
);
