import { assert, it } from "@effect/vitest";
import { type AddonSnapshot } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { writeAddonState } from "./files.ts";
import { ADDON_FIXTURES } from "./testFixtures.ts";
import { id, threadId, thread, setup, services, entry, READ, WRITE } from "./AddonHost.testkit.ts";

it.effect("an observer hears a completed turn and reaches a desktop host", () =>
  Effect.gen(function* () {
    const { host, bridge } = yield* setup({ files: ["deploy-watcher"] });
    const finished = thread({ id: "t1", title: "Ship it" });

    const requests = yield* host
      .desktopRequests(true)
      .pipe(Stream.runHead, Effect.forkChild({ startImmediately: true }));

    yield* bridge.emit({
      kind: "turn.completed",
      thread: finished,
      turnId: "turn-1",
      status: "completed",
    });

    assert.deepEqual(Option.getOrThrow(yield* Fiber.join(requests)), {
      kind: "notify",
      addonId: id("deploy-watcher"),
      title: "Turn finished",
      body: "Ship it",
      threadId: threadId("t1"),
    });
  }).pipe(Effect.provide(services), Effect.scoped),
);

interface ScheduleProbe {
  runs: number;
  started: () => void;
  aborted: () => void;
  gate: Promise<void>;
}

declare global {
  var addonScheduleProbe: ScheduleProbe | undefined;
}

const scheduled = (marker: string) => `export default T3.addon({
  id: "ticker",
  name: "Ticker",
  triggers: {
    schedules: [{
      id: "tick",
      when: { every: "1m" },
      timeout: "5m",
      run: async (ctx) => {
        const probe = globalThis.addonScheduleProbe;
        probe.runs += 1;
        ctx.signal.addEventListener("abort", () => probe.aborted());
        ctx.log.info("${marker}");
        probe.started();
        await probe.gate;
      },
    }],
  },
});
`;

it.effect("a schedule runs, skips a tick while still running, and stops on reload", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<void>();
    const aborted = yield* Deferred.make<void>();
    let release = () => {};

    const probe: ScheduleProbe = {
      runs: 0,
      started: () => Queue.offerUnsafe(started, undefined),
      aborted: () => Deferred.doneUnsafe(aborted, Effect.void),
      gate: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        globalThis.addonScheduleProbe = probe;
      }),
      () =>
        Effect.sync(() => {
          globalThis.addonScheduleProbe = undefined;
        }),
    );

    const { host } = yield* setup();
    const installed = yield* host.install(scheduled("first"));
    assert.isTrue(installed.ok);

    yield* TestClock.adjust("1 minute");
    yield* Queue.take(started);
    assert.equal(probe.runs, 1);

    yield* TestClock.adjust("1 minute");
    assert.equal(probe.runs, 1);
    const logs = yield* host.getLogs(id("ticker"));
    assert.isTrue(
      logs.some((line) => line.source === "schedule:tick" && line.message.startsWith("Skipped")),
    );

    release();
    yield* TestClock.adjust("1 minute");
    yield* Queue.take(started);
    assert.equal(probe.runs, 2);

    const updated = yield* host.update(
      id("ticker"),
      scheduled("second").replace('every: "1m"', 'every: "1h"'),
    );

    assert.isTrue(updated.ok);
    yield* Deferred.await(aborted);

    yield* TestClock.adjust("59 minutes");
    assert.equal(probe.runs, 2);
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("install refuses a source that does not load, and changes nothing", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const { host, addonsDir, snapshotWhere } = yield* setup();
    const before = yield* snapshotWhere(() => true);

    const broken = yield* host.install(ADDON_FIXTURES["syntax-error"]);
    assert.isFalse(broken.ok);
    assert.deepEqual((yield* fileSystem.readDirectory(addonsDir)).sort(), ["t3-addons.d.ts"]);
    assert.deepEqual(yield* snapshotWhere(() => true), before);

    const installed = yield* host.install(ADDON_FIXTURES.turns);
    assert.deepEqual(installed, { ok: true, id: id("turns"), state: { status: "active" } });
    assert.equal(yield* host.getSource(id("turns")), ADDON_FIXTURES.turns);

    assert.deepEqual(yield* host.install(ADDON_FIXTURES.turns), {
      ok: false,
      message: 'An add-on with the id "turns" is installed already. Update it instead.',
    });
    const renamed = yield* host.update(id("turns"), ADDON_FIXTURES["write-op"]);
    assert.isFalse(renamed.ok);
    assert.equal(yield* host.getSource(id("turns")), ADDON_FIXTURES.turns);
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("install turns down definitions that cannot work, saying why", () =>
  Effect.gen(function* () {
    const { host } = yield* setup();
    const addon = (body: string) => `export default T3.addon({ id: "bad", name: "Bad", ${body} });`;

    const cases: ReadonlyArray<readonly [string, RegExp]> = [
      [
        addon(`ui: { commands: [{ id: "c", title: "C", scope: "global", op: "missing" }] }`),
        /no op named "missing"/,
      ],
      [
        addon(
          `ops: { go: { access: "read", run: () => 1 } }, ui: { desktopMenu: [{ id: "m", label: "M", scope: "thread", op: "gone" }] }`,
        ),
        /no op named "gone"/,
      ],
      [
        addon(
          `triggers: { schedules: [{ id: "s", when: { every: "1m", cron: "* * * * *" }, run: () => {} }] }`,
        ),
        /exactly one/,
      ],
      [addon(`triggers: { schedules: [{ id: "s", when: {}, run: () => {} }] }`), /exactly one/],
      [
        addon(`triggers: { schedules: [{ id: "s", when: { every: "soon" }, run: () => {} }] }`),
        /not a duration/,
      ],
      [
        addon(`triggers: { schedules: [{ id: "s", when: { cron: "every day" }, run: () => {} }] }`),
        /cron/,
      ],
      [
        addon(`triggers: { schedules: [{ id: "s", when: { every: "1ms" }, run: () => {} }] }`),
        /too short; the minimum is 10s/,
      ],
      [
        addon(
          `triggers: { schedules: [{ id: "s", when: { every: "1m" }, timeout: "6m", run: () => {} }] }`,
        ),
        /too long; the maximum is 5m/,
      ],
      [
        addon(
          `triggers: { hooks: { beforeTurnSend: { timeout: "1h", run: () => ({ action: "allow" }) } } }`,
        ),
        /too long; the maximum is 30s/,
      ],
      [
        addon(
          `ops: { go: { access: "read", mcp: { description: "Go" }, input: Schema.String, run: () => 1 } }`,
        ),
        /takes an object as input/,
      ],
      [
        addon(
          `ui: { views: [{ id: "v", title: "V", scope: "thread", slot: "page", html: "<p>" }] }`,
        ),
        /cannot go in the page slot/,
      ],
      [
        addon(
          `ui: { views: [{ id: "v", title: "V", scope: "global", slot: "right-panel", html: "<p>" }] }`,
        ),
        /cannot go in the right-panel slot/,
      ],
      [
        addon(
          `ui: { threadDetails: [{ id: "r", label: "R", row: () => null }, { id: "r", label: "R2", row: () => null }] }`,
        ),
        /used twice/,
      ],
      [addon(`settings: { n: { kind: "number", label: "N", default: "six" } }`), /default/],
      [
        addon(`settings: { s: { kind: "select", label: "S", options: ["a"], default: "b" } }`),
        /not one of its options/,
      ],
      [addon(`ui: { settingsPage: { kind: "iframe" } }`), /html/],
      [addon(`trigers: {}`), /trigers/],
      [`export default T3.addon({ id: "Bad_Id", name: "Bad" });`, /not an add-on id/],
      [`export default { id: "bad", name: "Bad" };`, /export default T3\.addon/],
      [
        `throw new Error("top-level boom"); export default T3.addon({ id: "bad", name: "Bad" });`,
        /top-level boom/,
      ],
      ["", /export default T3\.addon/],
      [`export default T3.addon({ id: " bad ", name: "Bad" });`, /not an add-on id/],
      [`// ${"x".repeat(1_000_000)}`, /longer than/],
    ];

    for (const [source, expected] of cases) {
      const result = yield* host.install(source);
      assert.isFalse(result.ok, source);
      assert.match(result.ok ? "" : result.message, expected, source);
    }

    const syntax = yield* host.install(ADDON_FIXTURES["syntax-error"]);
    assert.equal(syntax.ok ? undefined : syntax.line, 5);
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("remove with deleteData takes the file, the data folder and the secrets", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    const { host, dataDir, addonsDir, snapshotWhere } = yield* setup({
      files: ["write-op", "deploy-watcher"],
    });

    assert.equal(yield* host.callOp({ addonId: id("write-op"), op: "bump" }, WRITE), 1);
    assert.isTrue(yield* fileSystem.exists(`${dataDir}/write-op/store.json`));

    const kept = yield* host.remove(id("write-op"), { deleteData: false });
    assert.isTrue(kept.ok);
    assert.isFalse(yield* fileSystem.exists(`${addonsDir}/write-op.ts`));
    assert.isTrue(yield* fileSystem.exists(`${dataDir}/write-op/store.json`));

    yield* host.install(ADDON_FIXTURES["write-op"]);
    assert.equal(yield* host.callOp({ addonId: id("write-op"), op: "count" }, READ), 1);

    assert.isTrue((yield* host.setSettings(id("deploy-watcher"), {}, { apiKey: "k" })).ok);
    yield* host.remove(id("deploy-watcher"), { deleteData: true });
    yield* host.remove(id("write-op"), { deleteData: true });
    assert.isFalse(yield* fileSystem.exists(`${dataDir}/write-op`));
    assert.deepEqual((yield* snapshotWhere((current) => current.addons.length === 0)).addons, []);

    yield* host.install(ADDON_FIXTURES["deploy-watcher"]);
    const reinstalled = yield* snapshotWhere((current) => current.settings.length === 1);
    assert.isFalse(reinstalled.settings[0]?.values.find((value) => value.key === "apiKey")?.isSet);
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.live("a broken edit on disk keeps the last good version running, and a fix replaces it", () =>
  Effect.gen(function* () {
    const { write, remove, snapshotWhere, projectionWhere } = yield* setup({
      files: ["turns"],
      threads: [thread({ id: "t1", turnCount: 1 })],
    });

    const turnsState = (snapshot: AddonSnapshot) => entry(snapshot, "turns")?.state;
    const good = yield* snapshotWhere((current) => turnsState(current)?.status === "active");

    yield* write("turns", ADDON_FIXTURES["syntax-error"]);

    const broken = turnsState(
      yield* snapshotWhere((current) => turnsState(current)?.status === "error"),
    );

    assert.match(broken?.status === "error" ? (broken.activeVersion ?? "") : "", /^[0-9a-f]{8}$/);
    assert.deepEqual(good.rows, (yield* snapshotWhere(() => true)).rows);
    const { rows } = yield* projectionWhere("t1", (current) => current.rows.length === 1);
    assert.equal(rows[0]?.status === "shown" ? rows[0].row.value : undefined, "1 turn");

    yield* write("turns", ADDON_FIXTURES.turns.replace('name: "Turns"', 'name: "Turn Count"'));
    const fixed = yield* snapshotWhere((current) => entry(current, "turns")?.name === "Turn Count");
    assert.deepEqual(turnsState(fixed), { status: "active" });

    yield* remove("turns");
    yield* snapshotWhere((current) => current.addons.length === 0);
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.live("a state.json change on disk (t3 addons enable|disable) applies to the running host", () =>
  Effect.gen(function* () {
    const { dataDir, snapshotWhere } = yield* setup({ files: ["turns"] });
    const turnsStatus = (snapshot: AddonSnapshot) => entry(snapshot, "turns")?.state.status;
    yield* snapshotWhere((current) => turnsStatus(current) === "active");

    yield* writeAddonState(`${dataDir}/turns`, { enabled: false, settings: {} });
    yield* snapshotWhere((current) => turnsStatus(current) === "disabled");

    yield* writeAddonState(`${dataDir}/turns`, { enabled: true, settings: {} });
    yield* snapshotWhere((current) => turnsStatus(current) === "active");
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect(
  "install accepts identified op inputs, defaults settings to the form, and skips MCP names over 64",
  () =>
    Effect.gen(function* () {
      const { host, snapshotWhere } = yield* setup();
      const longId = "deploy-watcher-for-production-and-staging";

      const installed =
        yield* host.install(`class Input extends Schema.Class<Input>("Input")({ branch: Schema.String }) {}

export default T3.addon({
  id: "${longId}",
  name: "Long",
  settings: { apiKey: { kind: "secret", label: "API Key" } },
  ops: {
    getDeploymentStatusForBranch: { access: "read", mcp: { description: "Too long" }, run: () => 1 },
    annotated: {
      access: "read",
      mcp: { description: "Annotated" },
      input: Schema.Struct({ branch: Schema.String }).annotate({ identifier: "Branch" }),
      run: (_ctx, input) => input.branch,
    },
    classy: { access: "read", mcp: { description: "Class" }, input: Input, run: (_ctx, input) => input.branch },
  },
});
`);

      assert.isTrue(installed.ok, installed.ok ? "" : installed.message);
      const addonId = id(longId);
      const snapshot = yield* snapshotWhere((current) => current.addons.length === 1);
      assert.equal(entry(snapshot, longId)?.state.status, "active");
      assert.equal(entry(snapshot, longId)?.settingsPage, "form");

      const tools = yield* host.mcpTools;
      assert.deepEqual(
        tools.map((tool) => [tool.op, tool.inputJsonSchema.type]),
        [
          ["annotated", "object"],
          ["classy", "object"],
        ],
      );
      assert.equal(
        yield* host.callOp({ addonId, op: "classy", input: { branch: "feat" } }, READ),
        "feat",
      );
      assert.equal(
        yield* host.callOp({ addonId, op: "annotated", input: { branch: "main" } }, READ),
        "main",
      );

      const logs = yield* host.getLogs(addonId);
      assert.isTrue(
        logs.some(
          (line) =>
            line.level === "error" &&
            line.message.includes(
              `addon_${longId.replaceAll("-", "_")}_getDeploymentStatusForBranch`,
            ),
        ),
      );
    }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("remove with deleteData takes the secrets of an add-on disabled across a restart", () =>
  Effect.gen(function* () {
    const { host, settings, snapshotWhere } = yield* setup({ files: ["deploy-watcher"] });
    const deployWatcher = id("deploy-watcher");

    assert.isTrue((yield* host.setSettings(deployWatcher, {}, { apiKey: "k" })).ok);
    yield* host.setEnabled(deployWatcher, false);
    yield* settings.updateSettings({ addonsEnabled: false });
    yield* snapshotWhere((current) => current.availability === "off-by-setting");
    yield* settings.updateSettings({ addonsEnabled: true });
    yield* snapshotWhere(
      (current) => entry(current, "deploy-watcher")?.state.status === "disabled",
    );

    assert.isTrue((yield* host.remove(deployWatcher, { deleteData: true })).ok);
    assert.isTrue((yield* host.install(ADDON_FIXTURES["deploy-watcher"])).ok);

    const reinstalled = yield* snapshotWhere((current) => current.settings.length === 1);
    assert.isFalse(reinstalled.settings[0]?.values.find((value) => value.key === "apiKey")?.isSet);
  }).pipe(Effect.provide(services), Effect.scoped),
);

// SAFETY: the loaders install T3 as an object; this test reads and restores it.
const sharedGlobals = globalThis as { T3?: object | undefined };

it.effect("an add-on load keeps what a workflow put on the global T3", () =>
  Effect.gen(function* () {
    const workflowT3 = { workflow: () => undefined, agent: () => undefined };

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const before = sharedGlobals.T3;
        sharedGlobals.T3 = workflowT3;

        return before;
      }),
      (before) =>
        Effect.sync(() => {
          sharedGlobals.T3 = before;
        }),
    );

    const { host } = yield* setup();
    assert.isTrue((yield* host.install(ADDON_FIXTURES.turns)).ok);

    const installed = sharedGlobals.T3;
    assert.include(installed, workflowT3);
    assert.containsAllKeys(installed, ["addon"]);
  }).pipe(Effect.provide(services), Effect.scoped),
);

interface LateProbe {
  started: () => void;
  gate: Promise<void>;
}

declare global {
  var addonLateProbe: LateProbe | undefined;
}

const lateWriter = (marker: string) => `export default T3.addon({
  id: "late-writer",
  name: "Late Writer ${marker}",
  ops: {
    slow: {
      access: "write",
      run: async (ctx) => {
        const probe = globalThis.addonLateProbe;
        probe.started();
        await probe.gate;
        await ctx.store.set("k", "${marker}");
        ctx.log.info("late ${marker}");
        return "done";
      },
    },
    read: { access: "read", run: (ctx) => ctx.store.get("k") ?? null },
  },
});
`;

it.effect("an op still running after remove or update cannot write to the store or the log", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const started = yield* Queue.unbounded<void>();
    let release = () => {};

    const gated = () => {
      globalThis.addonLateProbe = {
        started: () => Queue.offerUnsafe(started, undefined),
        gate: new Promise<void>((resolve) => {
          release = resolve;
        }),
      };
    };

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        release();
        globalThis.addonLateProbe = undefined;
      }),
    );

    const { host, dataDir } = yield* setup();
    const lateWriterId = id("late-writer");
    const slow = host.callOp({ addonId: lateWriterId, op: "slow" }, WRITE);

    gated();
    assert.isTrue((yield* host.install(lateWriter("first"))).ok);
    const removed = yield* slow.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Queue.take(started);
    assert.isTrue((yield* host.remove(lateWriterId, { deleteData: true })).ok);
    release();
    assert.equal(yield* Fiber.join(removed), "done");
    assert.isFalse(yield* fileSystem.exists(`${dataDir}/late-writer`));

    gated();
    assert.isTrue((yield* host.install(lateWriter("second"))).ok);
    const updated = yield* slow.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Queue.take(started);
    assert.isTrue((yield* host.update(lateWriterId, lateWriter("third"))).ok);
    release();
    assert.equal(yield* Fiber.join(updated), "done");
    assert.isNull(yield* host.callOp({ addonId: lateWriterId, op: "read" }, READ));

    const logs = yield* host.getLogs(lateWriterId);
    assert.isFalse(logs.some((line) => line.message.startsWith("late")));
  }).pipe(Effect.provide(services), Effect.scoped),
);

interface LoadGate {
  gate: Promise<void>;
}

declare global {
  var addonLoadGate: LoadGate | undefined;
}

it.live(
  "the host is ready before add-ons finish loading, and the snapshot shows each once loaded",
  () =>
    Effect.gen(function* () {
      let release = () => {};

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          globalThis.addonLoadGate = {
            gate: new Promise<void>((resolve) => {
              release = resolve;
            }),
          };
        }),
        () =>
          Effect.sync(() => {
            release();
            globalThis.addonLoadGate = undefined;
          }),
      );

      const { host, snapshotWhere } = yield* setup({
        files: ["turns"],
        sources: {
          gated: `await globalThis.addonLoadGate.gate;
export default T3.addon({ id: "gated", name: "Gated" });
`,
        },
        awaitLoad: false,
      });

      const early = yield* snapshotWhere(() => true);
      assert.isUndefined(entry(early, "gated"));
      assert.deepEqual(yield* host.mcpTools, []);

      release();
      const loaded = yield* snapshotWhere((current) => current.addons.length === 2);
      assert.deepEqual(
        loaded.addons.map((addon) => [addon.id, addon.state.status]),
        [
          ["gated", "active"],
          ["turns", "active"],
        ],
      );
    }).pipe(Effect.provide(services), Effect.scoped),
);
