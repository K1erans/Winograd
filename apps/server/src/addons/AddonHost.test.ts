import { assert, it } from "@effect/vitest";
import {
  type AddonSnapshot,
  type AddonThreadProjection,
  type AddonViewUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  id,
  threadId,
  thread,
  setup,
  services,
  entry,
  READ,
  WRITE,
  fakeStatusApi,
} from "./AddonHost.testkit.ts";

it.effect("with the setting off nothing loads, and turning it on loads the folder", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    const { snapshotWhere, settings, addonsDir } = yield* setup({
      enabled: false,
      files: ["turns"],
    });

    const off = yield* snapshotWhere(() => true);
    assert.equal(off.availability, "off-by-setting");
    assert.deepEqual(off.addons, []);
    assert.isFalse(yield* fileSystem.exists(`${addonsDir}/t3-addons.d.ts`));

    yield* settings.updateSettings({ addonsEnabled: true });
    const on = yield* snapshotWhere((snapshot) => snapshot.addons.length === 1);
    assert.equal(on.availability, "on");
    assert.deepEqual(entry(on, "turns")?.state, { status: "active" });
    assert.isTrue(yield* fileSystem.exists(`${addonsDir}/t3-addons.d.ts`));

    yield* settings.updateSettings({ addonsEnabled: false });
    const offAgain = yield* snapshotWhere((snapshot) => snapshot.availability === "off-by-setting");
    assert.deepEqual(offAgain.rows, []);
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("the kill switch keeps everything off whatever the setting says", () =>
  Effect.gen(function* () {
    const { snapshotWhere, host } = yield* setup({ forcedOff: true, files: ["deploy-watcher"] });
    const snapshot = yield* snapshotWhere(() => true);

    assert.equal(snapshot.availability, "off-by-flag");
    assert.deepEqual(snapshot.addons, []);
    assert.deepEqual(yield* host.mcpTools, []);

    const refused = yield* Effect.flip(
      host.callOp({ addonId: id("deploy-watcher"), op: "getStatus", input: {} }, WRITE),
    );

    assert.equal(refused.reason, "off");
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("each fixture loads active with what it contributes", () =>
  Effect.gen(function* () {
    const { snapshotWhere } = yield* setup({
      files: ["compact-workspace", "deploy-watcher", "main-branch-guard", "turns"],
    });

    const snapshot = yield* snapshotWhere((current) => current.addons.length === 4);

    assert.deepEqual(
      snapshot.addons.map((addon) => [addon.id, addon.state.status]),
      [
        ["compact-workspace", "active"],
        ["deploy-watcher", "active"],
        ["main-branch-guard", "active"],
        ["turns", "active"],
      ],
    );
    assert.deepEqual(entry(snapshot, "deploy-watcher")?.contributes, {
      settings: 2,
      ops: 2,
      mcpTools: 2,
      rows: 1,
      views: 1,
      commands: 1,
      desktopMenu: 1,
      schedules: 1,
      hooks: ["onEvent"],
      providers: 0,
      css: false,
    });
    assert.deepEqual(entry(snapshot, "main-branch-guard")?.contributes.hooks, ["beforeTurnSend"]);
    assert.equal(entry(snapshot, "compact-workspace")?.settingsPage, "form");
    assert.deepEqual(
      snapshot.rows.map((row) => `${row.addonId}:${row.rowId}`),
      ["deploy-watcher:deploy", "turns:turns"],
    );
    assert.deepEqual(snapshot.views, [
      {
        addonId: id("deploy-watcher"),
        viewId: "logs",
        title: "Deploy Logs",
        scope: "thread",
        slot: "right-panel",
      },
    ]);
    assert.deepEqual(snapshot.commands, [
      {
        addonId: id("deploy-watcher"),
        commandId: "recheck",
        title: "Deploy Watcher: Recheck branch",
        scope: "thread",
        access: "write",
        conditional: true,
      },
    ]);
    assert.equal(snapshot.desktopMenu[0]?.label, "Recheck Deploy");
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("compact-workspace's CSS follows its settings and leaves when disabled", () =>
  Effect.gen(function* () {
    const { host, snapshotWhere } = yield* setup({ files: ["compact-workspace"] });
    const css = (snapshot: AddonSnapshot) => snapshot.styles[0]?.css ?? "";

    assert.include(
      css(yield* snapshotWhere((current) => current.styles.length === 1)),
      "border-radius: 6px",
    );

    const changed = yield* host.setSettings(id("compact-workspace"), {
      radius: 12,
      density: "cozy",
    });

    assert.isTrue(changed.ok);
    const restyled = css(yield* snapshotWhere((current) => css(current).includes("12px")));
    assert.include(restyled, "--row-gap: 6px");

    const wrongType = yield* host.setSettings(id("compact-workspace"), { radius: "big" });
    assert.deepEqual(wrongType, { ok: false, message: "radius takes a number." });
    const unknown = yield* host.setSettings(id("compact-workspace"), { color: "red" });
    assert.isFalse(unknown.ok);

    yield* host.setEnabled(id("compact-workspace"), false);
    const disabled = yield* snapshotWhere((current) => current.styles.length === 0);
    assert.deepEqual(entry(disabled, "compact-workspace")?.state, { status: "disabled" });

    yield* host.setEnabled(id("compact-workspace"), true);
    assert.include(css(yield* snapshotWhere((current) => current.styles.length === 1)), "12px");
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("CSS that fetches from elsewhere loses those declarations", () =>
  Effect.gen(function* () {
    const { snapshotWhere } = yield* setup({ files: ["remote-css"] });
    const [style] = (yield* snapshotWhere((current) => current.styles.length === 1)).styles;

    assert.include(style?.css, "rebeccapurple");
    assert.notInclude(style?.css, "url(");
    assert.notInclude(style?.css, "example.com");
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("deploy-watcher's row follows the store, and its op action returns an effect", () =>
  Effect.gen(function* () {
    const sent = yield* fakeStatusApi({ ok: true, label: "Live", url: "https://deploys.test/1" });

    const { host, projectionWhere, snapshotWhere } = yield* setup({
      files: ["deploy-watcher"],
      threads: [thread({ id: "t1", branch: "feat" })],
    });

    const deploy = (projection: AddonThreadProjection) => projection.rows[0];

    const before = deploy(yield* projectionWhere("t1", (current) => current.rows.length === 1));
    assert.equal(before?.status, "shown");
    assert.deepEqual(before?.status === "shown" ? before.row : undefined, {
      value: "Unknown",
      tone: "muted",
      actions: [
        { kind: "effect", label: "Copy ID", effect: { kind: "copy", text: "t1" } },
        { kind: "effect", label: "Logs", effect: { kind: "openView", viewId: "logs" } },
        { kind: "op", label: "Recheck", access: "write" },
      ],
    });

    const secret = "sk-very-secret";
    assert.isTrue((yield* host.setSettings(id("deploy-watcher"), {}, { apiKey: secret })).ok);

    const result = yield* host.runAction(
      {
        addonId: id("deploy-watcher"),
        source: { kind: "row", threadId: threadId("t1"), rowId: "deploy", actionIndex: 2 },
      },
      WRITE,
    );

    assert.deepEqual(result, {
      data: { ok: true, label: "Live", url: "https://deploys.test/1" },
      effect: { kind: "toast", message: "Deploy: Live" },
    });
    assert.deepEqual(sent, [`Bearer ${secret}`]);

    const after = deploy(
      yield* projectionWhere(
        "t1",
        (current) => current.rows[0]?.status === "shown" && current.rows[0].row.value === "Live",
      ),
    );

    assert.equal(after?.status === "shown" ? after.row.tone : undefined, "success");
    assert.equal(after?.status === "shown" ? after.row.link : undefined, "https://deploys.test/1");

    const clientSide = yield* Effect.flip(
      host.runAction(
        {
          addonId: id("deploy-watcher"),
          source: { kind: "row", threadId: threadId("t1"), rowId: "deploy", actionIndex: 0 },
        },
        WRITE,
      ),
    );

    assert.equal(clientSide.reason, "invalid-input");

    const snapshot = yield* snapshotWhere(() => true);
    const text = JSON.stringify(snapshot);
    assert.notInclude(text, secret);
    const apiKey = snapshot.settings[0]?.values.find((value) => value.key === "apiKey");
    assert.deepEqual(apiKey, {
      key: "apiKey",
      field: { kind: "secret", label: "API Key" },
      value: null,
      isSet: true,
    });
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("ops check access and input before they run", () =>
  Effect.gen(function* () {
    yield* fakeStatusApi({ ok: false, label: "Failed" });
    const { host } = yield* setup({ files: ["deploy-watcher", "write-op"] });
    const deployWatcher = id("deploy-watcher");

    const forbidden = yield* Effect.flip(
      host.callOp({ addonId: deployWatcher, op: "recheck", input: { branch: "feat" } }, READ),
    );

    assert.equal(forbidden.reason, "forbidden");
    const bump = yield* Effect.flip(host.callOp({ addonId: id("write-op"), op: "bump" }, READ));
    assert.equal(bump.reason, "forbidden");

    for (const input of [{ branch: 1 }, {}, "feat", undefined]) {
      const invalid = yield* Effect.flip(
        host.callOp({ addonId: deployWatcher, op: "getStatus", input }, READ),
      );

      assert.equal(invalid.reason, "invalid-input");
    }

    assert.isNull(
      yield* host.callOp(
        { addonId: deployWatcher, op: "getStatus", input: { branch: "feat" } },
        READ,
      ),
    );
    yield* host.callOp({ addonId: deployWatcher, op: "recheck", input: { branch: "feat" } }, WRITE);
    assert.deepEqual(
      yield* host.callOp(
        { addonId: deployWatcher, op: "getStatus", input: { branch: "feat" } },
        READ,
      ),
      { ok: false, label: "Failed" },
    );

    const missing = yield* Effect.flip(host.callOp({ addonId: deployWatcher, op: "nope" }, WRITE));
    assert.equal(missing.reason, "not-found");
    const nobody = yield* Effect.flip(host.callOp({ addonId: id("nobody"), op: "x" }, WRITE));
    assert.equal(nobody.reason, "not-found");

    assert.deepEqual(
      (yield* host.mcpTools).map((tool) => [tool.name, tool.access, tool.inputJsonSchema.type]),
      [
        ["addon_deploy_watcher_getStatus", "read", "object"],
        ["addon_deploy_watcher_recheck", "write", "object"],
      ],
    );
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("a thread view gets its document, then props that follow the store", () =>
  Effect.gen(function* () {
    yield* fakeStatusApi({ ok: true, label: "Live" });

    const { host } = yield* setup({
      files: ["deploy-watcher"],
      threads: [thread({ id: "t1", branch: "feat" })],
    });

    const updates = yield* Queue.unbounded<AddonViewUpdate>();

    yield* host
      .viewUpdates({ addonId: id("deploy-watcher"), viewId: "logs", threadId: threadId("t1") })
      .pipe(
        Stream.runForEach((update) => Queue.offer(updates, update)),
        Effect.forkChild,
      );

    const document = yield* Queue.take(updates);
    assert.equal(document.type, "document");
    assert.include(document.type === "document" ? document.html : "", "winograd.onProps");
    assert.deepEqual(yield* Queue.take(updates), {
      type: "props",
      props: { branch: "feat", status: null },
    });

    yield* host.callOp(
      { addonId: id("deploy-watcher"), op: "recheck", input: { branch: "feat" } },
      WRITE,
    );
    assert.deepEqual(yield* Queue.take(updates), {
      type: "props",
      props: { branch: "feat", status: { ok: true, label: "Live" } },
    });

    const noThread = yield* Effect.flip(
      Stream.runHead(host.viewUpdates({ addonId: id("deploy-watcher"), viewId: "logs" })),
    );

    assert.equal(noThread.reason, "not-found");

    const missingThread = yield* Effect.flip(
      Stream.runHead(
        host.viewUpdates({
          addonId: id("deploy-watcher"),
          viewId: "logs",
          threadId: threadId("missing"),
        }),
      ),
    );

    assert.equal(missingThread.message, 'The thread "missing" was not found.');

    const noView = yield* Effect.flip(
      Stream.runHead(
        host.viewUpdates({
          addonId: id("deploy-watcher"),
          viewId: "nope",
          threadId: threadId("t1"),
        }),
      ),
    );

    assert.equal(noView.reason, "not-found");
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("a command whose input is null is not offered and does not run", () =>
  Effect.gen(function* () {
    const { host, projectionWhere } = yield* setup({
      files: ["deploy-watcher"],
      threads: [thread({ id: "plain" }), thread({ id: "branched", branch: "feat" })],
    });

    assert.deepEqual(
      (yield* projectionWhere("plain", (current) => current.rows.length === 1)).available,
      [],
    );
    assert.deepEqual(
      (yield* projectionWhere("branched", (current) => current.rows.length === 1)).available,
      [
        { addonId: id("deploy-watcher"), kind: "command", id: "recheck" },
        { addonId: id("deploy-watcher"), kind: "menu", id: "recheck" },
      ],
    );

    const refused = yield* Effect.flip(
      host.runAction(
        {
          addonId: id("deploy-watcher"),
          source: { kind: "command", commandId: "recheck", threadId: threadId("plain") },
        },
        WRITE,
      ),
    );

    assert.equal(refused.reason, "invalid-input");
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("a row that throws degrades only itself and is logged", () =>
  Effect.gen(function* () {
    const { host, projectionWhere } = yield* setup({
      files: ["throwing-row", "turns"],
      threads: [thread({ id: "t1", title: "Hello", turnCount: 3 })],
    });

    const { rows } = yield* projectionWhere("t1", (current) => current.rows.length === 3);

    assert.deepEqual(
      rows.map((row) => [row.rowId, row.status]),
      [
        ["broken", "error"],
        ["fine", "shown"],
        ["turns", "shown"],
      ],
    );
    assert.equal(rows[0]?.status === "error" ? rows[0].message : undefined, "row exploded");
    assert.equal(rows[2]?.status === "shown" ? rows[2].row.value : undefined, "3 turns");

    const logs = yield* host.getLogs(id("throwing-row"));
    assert.isTrue(logs.some((line) => line.level === "error" && line.source === "row:broken"));
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("a turn on main is blocked with the guard's reason, and the thread shows it", () =>
  Effect.gen(function* () {
    const onMain = thread({ id: "t1", branch: "main" });

    const { host, projectionWhere } = yield* setup({
      files: ["main-branch-guard"],
      threads: [onMain],
    });

    const blocked = yield* host.beforeTurnSend({ thread: onMain, prompt: "hi" });
    assert.equal(blocked.action, "block");
    assert.deepEqual(
      { ...blocked.notices[0], at: undefined },
      {
        addonId: id("main-branch-guard"),
        addonName: "Main Branch Guard",
        kind: "blocked",
        reason: "Use a worktree instead of sending turns on main.",
        at: undefined,
      },
    );

    const allowed = yield* host.beforeTurnSend({
      thread: thread({ id: "t2", branch: "feat" }),
      prompt: "hi",
    });

    assert.deepEqual(allowed, { action: "allow", prompt: "hi", notices: [] });

    const { notices } = yield* projectionWhere("t1", (current) => current.notices.length === 1);
    assert.equal(notices[0]?.kind, "blocked");
  }).pipe(Effect.provide(services), Effect.scoped),
);

it.effect("a guard that never answers times out, and the turn goes ahead with a notice", () =>
  Effect.gen(function* () {
    const { host } = yield* setup({ files: ["hanging-guard"] });

    const deciding = yield* host
      .beforeTurnSend({ thread: thread({ id: "t1" }), prompt: "hi" })
      .pipe(Effect.forkChild({ startImmediately: true }));

    yield* TestClock.adjust("3 seconds");
    const decision = yield* Fiber.join(deciding);

    assert.equal(decision.action, "allow");
    assert.equal(decision.action === "allow" ? decision.prompt : undefined, "hi");
    assert.deepEqual(
      decision.notices.map((notice) => notice.kind),
      ["timed-out"],
    );
  }).pipe(Effect.provide(services), Effect.scoped),
);

const unreadable = `const loop: Record<string, unknown> = { kind: "copy", text: "x" };
loop.self = loop;

const deep = () => {
  let value: unknown = 1;
  for (let level = 0; level < 200; level++) value = [value];
  return value;
};

export default T3.addon({
  id: "unreadable",
  name: "Unreadable",
  ops: {
    loop: { access: "read", run: () => loop },
    getter: { access: "read", run: () => ({ get boom() { throw new Error("boom getter"); } }) },
    deep: { access: "read", run: deep },
    big: { access: "read", run: () => ({ n: 1n }) },
  },
  ui: {
    threadDetails: [
      { id: "bad", label: "Bad", row: () => ({ value: "x", actions: [{ label: "Copy", effect: loop }] }) },
      { id: "good", label: "Good", row: () => ({ value: "fine" }) },
    ],
    views: [{ id: "v", title: "V", scope: "global", slot: "page", html: "<p>v</p>", props: () => loop }],
  },
});
`;

it.effect(
  "values that are not JSON (cycles, throwing getters, deep nesting, BigInt) fail only their own surface",
  () =>
    Effect.gen(function* () {
      const { host, projectionWhere } = yield* setup({
        files: ["turns"],
        sources: { unreadable },
        threads: [thread({ id: "t1", turnCount: 2 })],
      });

      const { rows } = yield* projectionWhere("t1", (current) => current.rows.length === 3);

      assert.deepEqual(
        rows.map((row) => [row.addonId, row.rowId, row.status]),
        [
          ["turns", "turns", "shown"],
          ["unreadable", "bad", "error"],
          ["unreadable", "good", "shown"],
        ],
      );

      for (const [op, expected] of [
        ["loop", /refers back to itself/],
        ["getter", /boom getter/],
        ["deep", /nested more than 64/],
        ["big", /BigInt/],
      ] as const) {
        const failure = yield* Effect.flip(host.callOp({ addonId: id("unreadable"), op }, READ));
        assert.equal(failure._tag, "AddonRequestError");
        assert.equal(failure.reason, "failed");
        assert.match(failure.message, expected);
      }

      const view = yield* host
        .viewUpdates({ addonId: id("unreadable"), viewId: "v" })
        .pipe(Stream.take(1), Stream.runCollect);

      assert.deepEqual(
        view.map((update) => update.type),
        ["document"],
      );

      const sources = (yield* host.getLogs(id("unreadable")))
        .filter((line) => line.level === "error")
        .map((line) => line.source);

      for (const source of ["row:bad", "op:loop", "op:getter", "op:deep", "op:big", "view:v"]) {
        assert.include(sources, source);
      }
    }).pipe(Effect.provide(services), Effect.scoped),
);
