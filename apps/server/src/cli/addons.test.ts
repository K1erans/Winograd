// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { cli } from "../binCli.ts";

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);

const tempBaseDir = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-addons-cli-"))),
  (baseDir) => Effect.sync(() => NodeFS.rmSync(baseDir, { recursive: true, force: true })),
);

const SOURCE = `export default T3.addon({ id: "turns", name: "Turns" });\n`;

it.effect("lists add-ons, disables and removes one with its data, without a server", () =>
  Effect.gen(function* () {
    const baseDir = yield* tempBaseDir;
    const addonsDir = NodePath.join(baseDir, "userdata", "addons");
    const dataDir = NodePath.join(baseDir, "userdata", "addons-data");
    const secretsDir = NodePath.join(baseDir, "userdata", "secrets");
    NodeFS.mkdirSync(addonsDir, { recursive: true });
    NodeFS.mkdirSync(secretsDir, { recursive: true });

    for (const name of ["turns.ts", "deploy-watcher.ts", "t3-addons.d.ts", "Not An Id.ts"]) {
      NodeFS.writeFileSync(NodePath.join(addonsDir, name), SOURCE);
    }

    NodeFS.writeFileSync(NodePath.join(secretsDir, "addon:turns:token.bin"), "secret");
    NodeFS.writeFileSync(NodePath.join(secretsDir, "addon:turns-two:token.bin"), "kept");

    yield* runCli(["addons", "list", "--base-dir", baseDir]);
    yield* runCli(["addons", "disable", " turns ", "--base-dir", baseDir]);
    yield* runCli(["addons", "list", "--base-dir", baseDir]);

    assert.deepEqual(
      JSON.parse(NodeFS.readFileSync(NodePath.join(dataDir, "turns", "state.json"), "utf8")),
      { enabled: false, settings: {} },
    );

    const missing = yield* runCli(["addons", "enable", "nope", "--base-dir", baseDir]).pipe(
      Effect.flip,
    );

    assert.include(missing.message, 'There is no add-on "nope"');

    yield* runCli(["addons", "remove", "turns", "--delete-data", "--base-dir", baseDir]);

    assert.deepEqual(NodeFS.readdirSync(addonsDir).toSorted(), [
      "Not An Id.ts",
      "deploy-watcher.ts",
      "t3-addons.d.ts",
    ]);
    assert.isFalse(NodeFS.existsSync(NodePath.join(dataDir, "turns")));
    assert.deepEqual(NodeFS.readdirSync(secretsDir), ["addon:turns-two:token.bin"]);

    const lines = (yield* TestConsole.logLines).map(String);

    assert.deepEqual(lines, [
      "deploy-watcher  enabled",
      "turns  enabled",
      "Disabled turns. A running server applies it at once.",
      "deploy-watcher  enabled",
      "turns  disabled",
      "Removed turns and its data.",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
    ),
  ),
);
