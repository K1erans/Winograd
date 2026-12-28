import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { importUserModule, UserModuleLoadError } from "./userModules.ts";

const folder = Effect.fn("folder")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-user-modules-" });

  const write = (name: string, source: string) =>
    fileSystem
      .writeFileString(path.join(directory, name), source)
      .pipe(Effect.as(path.join(directory, name)));

  return { directory, write };
});

const load = (file: string, globals: Readonly<Record<string, string>> = {}, deadlineMs = 5_000) =>
  importUserModule({ file, load: 0, globals: () => globals, deadlineMs });

it.live("a module sees the globals it is handed and gives back its default export", () =>
  Effect.gen(function* () {
    const { write } = yield* folder();
    const file = yield* write("greet.ts", "export default `${globalThis.Greeting}, world`;\n");

    assert.equal(yield* load(file, { Greeting: "hello" }), "hello, world");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("a module that exports nothing gives back undefined", () =>
  Effect.gen(function* () {
    const { write } = yield* folder();
    const commonJs = yield* write("plain.ts", "globalThis.Ran = true;\n");
    const esm = yield* write("esm.ts", "export const named = 1;\n");

    assert.isUndefined(yield* load(commonJs));
    assert.isUndefined(yield* load(esm));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("a module that throws fails with what it threw", () =>
  Effect.gen(function* () {
    const { write } = yield* folder();
    const file = yield* write("broken.ts", 'export {};\nthrow new Error("no good");\n');

    const failed = yield* Effect.flip(Effect.asVoid(load(file)));

    assert.instanceOf(failed, UserModuleLoadError);
    assert.equal(failed.module, file);
    assert.instanceOf(failed.cause, Error);
    assert.include(String(failed.cause), "no good");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("a module that never finishes loading fails at the deadline", () =>
  Effect.gen(function* () {
    const { write } = yield* folder();
    const file = yield* write("stuck.ts", "await new Promise(() => {});\nexport default 1;\n");

    const failed = yield* Effect.flip(Effect.asVoid(load(file, {}, 50)));

    assert.instanceOf(failed, UserModuleLoadError);
    assert.include(String(failed.cause), "did not finish loading");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("loads run one at a time, each with its own globals", () =>
  Effect.gen(function* () {
    const { write } = yield* folder();

    const source =
      "const before = globalThis.Who;\nawait new Promise((resolve) => setImmediate(resolve));\nexport default [before, globalThis.Who];\n";

    const first = yield* write("first.ts", source);
    const second = yield* write("second.ts", source);

    const loaded = yield* Effect.all(
      [load(first, { Who: "first" }), load(second, { Who: "second" })],
      {
        concurrency: "unbounded",
      },
    );

    assert.deepStrictEqual(loaded, [
      ["first", "first"],
      ["second", "second"],
    ]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Vitest's module runner loads a file its own way; only Node reloads by address and runs the hooks.
it.live("a later load sees the file and its local helpers as they are now", () =>
  Effect.gen(function* () {
    const { write } = yield* folder();
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* write("helper.ts", 'export const word = "old";\n');

    const file = yield* write(
      "main.ts",
      'import { word } from "./helper.ts";\nexport default `${word} ${globalThis.Tag}`;\n',
    );

    const twice = `
      import * as NodeFS from "node:fs";
      import * as NodePath from "node:path";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import { importUserModule } from ${JSON.stringify(new URL("./userModules.ts", import.meta.url).href)};
      const file = process.argv.at(-1);
      const helper = NodePath.join(NodePath.dirname(file), "helper.ts");
      const program = Effect.gen(function* () {
        const imports = new Set();
        const first = yield* importUserModule({ file, load: 1, globals: () => ({ Tag: "a" }), deadlineMs: 5000, imports });
        NodeFS.writeFileSync(helper, 'export const word = "new";\\n');
        NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8") + "// edited\\n");
        const second = yield* importUserModule({ file, load: 2, globals: () => ({ Tag: "b" }), deadlineMs: 5000 });
        return [first, second, [...imports].map((path) => NodePath.basename(path))];
      });
      console.log(JSON.stringify(await Effect.runPromise(Effect.provide(program, NodeServices.layer))));
    `;

    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "--eval", twice, file], {
        cwd: import.meta.dirname,
      }),
    );

    const [stdout, stderr] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: "unbounded" },
    );

    assert.equal(stdout.trim(), JSON.stringify(["old a", "new b", ["helper.ts"]]), stderr);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
