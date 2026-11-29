import type { EnvironmentId } from "@t3tools/contracts";
import { Predicate } from "effect";

import type { RenderCounterReport } from "./render-counter";
import type { Atom, AtomRegistry } from "effect/reactivity";
// Read by evals/mobile-behavior through the Hermes inspector; product modules load lazily so import order is unchanged.

type ThreadListV2StatusInput = Parameters<
  typeof import("../threads/threadListV2").resolveThreadListV2Status
>[0];

/** The props this probe reads from mounted fibers; any of them may be absent. */
interface ProbedProps {
  readonly listRef?: Feed["list"];
  readonly threadId?: unknown;
  readonly detailRef?: unknown;
  readonly environmentId?: unknown;
  readonly maintainScrollAtEnd?: unknown;
  readonly maintainVisibleContentPosition?: unknown;
  readonly value?: unknown;
  readonly chipsInert?: unknown;
  readonly status?: { readonly kind?: string } | null;
  readonly showScrollToEnd?: unknown;
  readonly data?: ReadonlyArray<{
    readonly type?: string;
    readonly item?: {
      readonly thread?: ThreadListV2StatusInput & { readonly id?: string };
      readonly pinned?: boolean;
    };
    readonly count?: number;
    readonly expanded?: boolean;
  }>;
  readonly renderItem?: unknown;
}

interface Fiber {
  readonly tag: number;
  readonly type: { readonly displayName?: string; readonly name?: string } | string | null;
  readonly child: Fiber | null;
  readonly sibling: Fiber | null;
  /** Host text fibers hold their string here instead of a props object. */
  readonly memoizedProps: ProbedProps | string | null;
}

interface DevToolsHook {
  onCommitFiberRoot?: (
    id: number,
    root: { current: Fiber & { readonly actualDuration?: number } },
    ...rest: ReadonlyArray<never>
  ) => void;
  __t3BehaviorProbe?: true;
}

interface ListState {
  readonly scroll: number;
  readonly scrollLength: number;
  readonly contentLength: number;
  readonly isAtEnd: boolean;
  readonly start: number;
  readonly end: number;
  readonly data: ReadonlyArray<{ readonly id?: string; readonly key?: string }>;
  readonly positionAtIndex: (index: number) => number;
}

interface Feed {
  readonly threadId: string;
  readonly environmentId: string;
  readonly list: { readonly current: { getState?: () => ListState } | null } | undefined;
  following: boolean | null;
}

// Every root React has committed; LogBox and other overlays commit their own.
const roots = new Set<{ current: Fiber }>();

function installCommitHook() {
  // SAFETY: React installs this global hook object with the shape DevToolsHook describes, or leaves it unset.
  const hook = (globalThis as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: DevToolsHook })
    .__REACT_DEVTOOLS_GLOBAL_HOOK__;

  if (!hook || !Predicate.isFunction(hook.onCommitFiberRoot)) {
    setTimeout(installCommitHook, 50);

    return;
  }

  if (hook.__t3BehaviorProbe) return;
  hook.__t3BehaviorProbe = true;
  const original = hook.onCommitFiberRoot.bind(hook);
  hook.onCommitFiberRoot = (id, next, ...rest) => {
    roots.add(next);

    // Development builds time each commit's render work on the root fiber.
    if (perf) perf.commits.push({ at: performance.now(), ms: next.current.actualDuration ?? 0 });

    return original(id, next, ...rest);
  };
}

/** What one measured interaction did, from `perfStart` to `perfStop`; read by mobile:metrics. */
interface PerfWindow {
  readonly startedAt: number;
  readonly inputs: Array<{ readonly kind: string; readonly at: number }>;
  readonly commits: Array<{ readonly at: number; readonly ms: number }>;
  readonly content: Array<{ readonly thread: string; readonly at: number; frameAt: number | null }>;
  readonly keys: number[];
}

let perf: PerfWindow | null = null;
const perfInput = (kind: string) => perf?.inputs.push({ kind, at: performance.now() });

// The app's input points (see perf-probe-hooks.ts); they record only inside a window.
Object.assign(globalThis, {
  __t3PerfProbe: {
    touchStart: () => perfInput("touch-start"),
    touchEnd: () => perfInput("touch-end"),
    menuAction: () => perfInput("menu-action"),
    key: () => {
      const window = perf;

      if (!window) return;
      const at = performance.now();
      window.inputs.push({ kind: "key", at });
      requestAnimationFrame(() => window.keys.push(performance.now() - at));
    },
    contentShown: (thread: string) => {
      const window = perf;

      if (!window) return;
      const entry: PerfWindow["content"][number] = { thread, at: performance.now(), frameAt: null };
      window.content.push(entry);
      requestAnimationFrame(() => {
        entry.frameAt = performance.now();
      });
    },
  },
});

/** Visits every mounted fiber; `enter` returns the context passed to the fiber's children. */
function walk<C>(fiber: Fiber | null, context: C, enter: (fiber: Fiber, context: C) => C) {
  let node = fiber;

  while (node) {
    const next = enter(node, context);

    if (node.child) walk(node.child, next, enter);
    node = node.sibling;
  }
}

const readAtom = <T>(atom: Atom.Atom<T>): T => {
  // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
  const { appAtomRegistry } = require("../../state/atom-registry") as {
    appAtomRegistry: AtomRegistry.AtomRegistry;
  };

  return appAtomRegistry.get(atom);
};

/** Mounted thread feeds, the composer text the native editor was given, and the status pill. */
function scanTree() {
  const feeds = new Map<string, Feed>();
  const editors: Array<{ value: string; expanded: boolean }> = [];
  let floatingStatus: string | null = null;

  let homeList: Array<{
    type: string;
    threadId?: string;
    status?: string;
    pinned?: boolean;
    count?: number;
    expanded?: boolean;
  }> | null = null;

  const enter = (fiber: Fiber, feed: Feed | null): Feed | null => {
    const props = fiber.memoizedProps;

    if (props === null || Predicate.isString(props)) return feed;

    if ("listRef" in props && Predicate.isString(props.threadId) && "detailRef" in props) {
      const existing = feeds.get(props.threadId);

      if (existing) return existing;

      const created: Feed = {
        threadId: props.threadId,
        environmentId: String(props.environmentId),
        list: props.listRef,
        following: null,
      };

      feeds.set(props.threadId, created);

      return created;
    }

    if (feed && "maintainScrollAtEnd" in props && "maintainVisibleContentPosition" in props)
      feed.following = props.maintainScrollAtEnd !== false;

    if (Predicate.isString(props.value) && "chipsInert" in props)
      editors.push({ value: props.value, expanded: props.chipsInert === false });

    if ("status" in props && "showScrollToEnd" in props) {
      floatingStatus = props.status?.kind ?? null;
    }

    if (homeList === null && Array.isArray(props.data) && "renderItem" in props) {
      const data = props.data;

      if (data.some((entry) => entry?.type?.startsWith("v2-"))) {
        // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
        const { resolveThreadListV2Status } = require("../threads/threadListV2") as {
          resolveThreadListV2Status: (thread: ThreadListV2StatusInput) => string;
        };

        homeList = data.map((entry) => {
          const row: NonNullable<typeof homeList>[number] = { type: String(entry.type) };

          if (entry.item?.thread?.id) {
            row.threadId = entry.item.thread.id;
            row.status = resolveThreadListV2Status(entry.item.thread);
            row.pinned = entry.item.pinned === true;
          }

          if (Predicate.isNumber(entry.count)) row.count = entry.count;

          if (Predicate.isBoolean(entry.expanded)) row.expanded = entry.expanded;

          return row;
        });
      }
    }

    return feed;
  };

  for (const root of roots) walk(root.current, null, enter);

  return { feeds: [...feeds.values()], editors, floatingStatus, homeList };
}

function feedState(feed: Feed) {
  const state = feed.list?.current?.getState?.();

  if (!state) return { threadId: feed.threadId, ready: false as const };
  const start = Math.max(0, state.start);
  const end = Math.min(state.data.length - 1, state.end);
  const rows: Record<string, number> = {};

  for (let index = start; index <= end; index++) {
    const row = state.data[index];
    const key = row?.id ?? row?.key;

    if (key) rows[key] = Math.round(state.positionAtIndex(index) - state.scroll);
  }

  return {
    threadId: feed.threadId,
    ready: true as const,
    scroll: Math.round(state.scroll),
    viewport: Math.round(state.scrollLength),
    content: Math.round(state.contentLength),
    fromEnd: Math.round(state.contentLength - state.scroll - state.scrollLength),
    atEnd: state.isAtEnd,
    following: feed.following,
    count: state.data.length,
    /** Screen y of each visible row, keyed by row id. */
    rows,
  };
}

function route() {
  // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
  const { rootNavigationRef } =
    require("../../lib/rootNavigation") as typeof import("../../lib/rootNavigation");

  if (!rootNavigationRef.isReady()) return null;
  const current = rootNavigationRef.getCurrentRoute();

  // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
  const { workspaceHasColumns } = require("../layout/workspace/workspace-selection-store") as {
    workspaceHasColumns: () => boolean;
  };

  return {
    name: current?.name ?? null,
    params: current?.params ?? {},
    columns: workspaceHasColumns(),
  };
}

function routeParam(at: ReturnType<typeof route>, key: "threadId" | "environmentId") {
  const params = at?.params;

  return Predicate.hasProperty(params, key) && Predicate.isString(params[key]) ? params[key] : null;
}

function snapshot() {
  const scan = scanTree();
  const at = route();
  const threadId = routeParam(at, "threadId");
  const environmentId = routeParam(at, "environmentId");

  const threadKey = threadId && environmentId ? `${environmentId}:${threadId}` : null;

  // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
  const { composerDraftsAtom } = require("../../state/use-composer-drafts") as {
    composerDraftsAtom: Atom.Atom<Record<string, { text?: string }>>;
  };

  // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
  const { threadComposerErrorsAtom } = require("../../state/thread-composer-error") as {
    threadComposerErrorsAtom: Atom.Atom<Record<string, { message: string }>>;
  };

  const drafts = readAtom(composerDraftsAtom);
  const errors = readAtom(threadComposerErrorsAtom);

  // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
  const { KeyboardController } = require("react-native-keyboard-controller") as {
    KeyboardController: { isVisible: () => boolean };
  };

  const feed = visibleFeed(scan.feeds);

  // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
  const { environmentThreadShells } = require("../../state/threads") as {
    environmentThreadShells: {
      threadShellsAtom: Atom.Atom<
        ReadonlyArray<ThreadListV2StatusInput & { id: string; environmentId: string }>
      >;
    };
  };

  // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
  const { resolveThreadListV2Status } = require("../threads/threadListV2") as {
    resolveThreadListV2Status: (thread: ThreadListV2StatusInput) => string;
  };

  const shells = readAtom(environmentThreadShells.threadShellsAtom);

  return {
    /** Saved environments the app has threads from. */
    environments: [...new Set(shells.map((shell) => shell.environmentId))],
    /** The app's own status for every thread it knows, including rows folded into a shelf. */
    threads: Object.fromEntries(
      shells.map((shell) => [shell.id, resolveThreadListV2Status(shell)]),
    ),
    route: at,
    feed: feed ? feedState(feed) : null,
    composer: {
      key: threadKey,
      draft: threadKey ? (drafts[threadKey]?.text ?? "") : null,
      drafts: Object.fromEntries(
        Object.entries(drafts).map(([key, draft]) => [key, draft.text ?? ""]),
      ),
      editors: scan.editors,
      error: threadKey ? (errors[threadKey]?.message ?? null) : null,
      keyboard: KeyboardController.isVisible(),
    },
    floatingStatus: scan.floatingStatus,
    homeList: scan.homeList,
  };
}

interface FrameRecording {
  js: number[];
  on: boolean;
}

const frames: FrameRecording = { js: [], on: false };

function jsFrame(time: number) {
  if (!frames.on) return;
  frames.js.push(time);
  requestAnimationFrame(jsFrame);
}

function uiFramesStart() {
  "worklet";
  // SAFETY: these UI-runtime globals are only ever written by uiFramesStart and uiFramesStop.
  const ui = globalThis as { __t3UiFrames?: number[]; __t3UiFramesOn?: boolean };
  ui.__t3UiFrames = [];
  ui.__t3UiFramesOn = true;

  const tick = (time: number) => {
    if (!ui.__t3UiFramesOn) return;
    ui.__t3UiFrames!.push(time);
    requestAnimationFrame(tick);
  };

  requestAnimationFrame(tick);
}

function uiFramesStop() {
  "worklet";
  // SAFETY: these UI-runtime globals are only ever written by uiFramesStart and uiFramesStop.
  const ui = globalThis as { __t3UiFrames?: number[]; __t3UiFramesOn?: boolean };
  ui.__t3UiFramesOn = false;

  return ui.__t3UiFrames ?? [];
}

function feedSample(time: number, feed: Feed) {
  const { following: _following, ...state } = feedState(feed);

  return { at: time, ...state };
}

let samples: Array<ReturnType<typeof feedSample>> = [];
let sampled: Feed | null = null;

// The feed is found once per recording; a tree walk on every frame would itself cause jank.
function sampleFeed(time: number) {
  if (!sampled) return;
  samples.push(feedSample(time, sampled));
  requestAnimationFrame(sampleFeed);
}

function visibleFeed(feeds: ReadonlyArray<Feed>) {
  const threadId = routeParam(route(), "threadId");

  return feeds.find((feed) => feed.threadId === threadId) ?? feeds.at(-1) ?? null;
}

installCommitHook();

Object.assign(globalThis, {
  __t3Behavior: {
    open(url: string) {
      // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
      const { Linking } = require("react-native") as typeof import("react-native");
      void Linking.openURL(url);

      return true;
    },
    /** Restarts the JS app; deferred so the inspector call can reply first. */
    reload() {
      // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
      const { DevSettings } = require("react-native") as typeof import("react-native");
      setTimeout(() => DevSettings.reload(), 100);

      return true;
    },
    state: () => JSON.stringify(snapshot()),
    /** Removes these saved environments (and their cached threads) through the app's own command. */
    async forgetEnvironments(ids: ReadonlyArray<EnvironmentId>) {
      // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
      const { runAtomCommand } =
        require("@t3tools/client-runtime/state/runtime") as typeof import("@t3tools/client-runtime/state/runtime");

      // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
      const { appAtomRegistry } =
        require("../../state/atom-registry") as typeof import("../../state/atom-registry");

      // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
      const { environmentCatalog } =
        require("../../connection/catalog") as typeof import("../../connection/catalog");

      for (const id of ids)
        await runAtomCommand(appAtomRegistry, environmentCatalog.remove, id, {
          label: "behavior probe",
        });

      return true;
    },
    /** Records JS and UI frame times, and the visible feed on every JS frame. */
    recordStart(withFeed: boolean) {
      // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
      const { scheduleOnUI } =
        require("react-native-worklets") as typeof import("react-native-worklets");

      frames.js = [];
      frames.on = true;
      requestAnimationFrame(jsFrame);
      scheduleOnUI(uiFramesStart);
      samples = [];
      sampled = withFeed ? visibleFeed(scanTree().feeds) : null;

      if (sampled) requestAnimationFrame(sampleFeed);

      return true;
    },
    recordStop() {
      // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
      const { runOnUISync } =
        require("react-native-worklets") as typeof import("react-native-worklets");

      frames.on = false;
      sampled = null;

      return JSON.stringify({ js: frames.js, ui: runOnUISync(uiFramesStop), feed: samples });
    },
    /** Opens a perf window: inputs, commits, timeline content and frames until `perfStop`. */
    perfStart() {
      perf = { startedAt: performance.now(), inputs: [], commits: [], content: [], keys: [] };
      // SAFETY: render-counter.ts installs this global, or it is unset when that probe is not loaded.
      const counter = globalThis as { __t3RenderCounterStart?: () => boolean };
      counter.__t3RenderCounterStart?.();

      return this.recordStart(false);
    },
    /** Cheap progress of the open window, so the harness can wait for quiet without a tree walk. */
    perfPeek() {
      const window = perf;

      const last = Math.max(
        window?.inputs.at(-1)?.at ?? 0,
        window?.commits.at(-1)?.at ?? 0,
        window?.content.at(-1)?.frameAt ?? 0,
      );

      return JSON.stringify({
        now: performance.now(),
        last,
        inputs: window?.inputs.length ?? 0,
        content: window?.content.flatMap((entry) => (entry.frameAt === null ? [] : [entry.thread])),
      });
    },
    perfStop() {
      const window = perf;
      perf = null;
      // SAFETY: render-counter.ts installs this global, or it is unset when that probe is not loaded.
      const counter = globalThis as { __t3RenderCounterStop?: () => RenderCounterReport };
      // SAFETY: recordStop serializes `{ js: number[], ui: number[], feed }` just above.
      const { js, ui } = JSON.parse(this.recordStop()) as { js: number[]; ui: number[] };

      // SAFETY: Hermes exposes HermesInternal with these stats; other runtimes leave it unset.
      const hermes = (
        globalThis as { HermesInternal?: { getInstrumentedStats?: () => Record<string, number> } }
      ).HermesInternal?.getInstrumentedStats?.();

      return JSON.stringify({
        ...window,
        js,
        ui,
        renders: counter.__t3RenderCounterStop?.() ?? null,
        heapBytes: hermes?.js_heapSize ?? null,
      });
    },
    /** What the app holds: atom registry nodes by label, and mounted fibers by component. */
    retention() {
      // SAFETY: require returns this module's exports; it is loaded lazily so import order is unchanged.
      const { appAtomRegistry } = require("../../state/atom-registry") as {
        appAtomRegistry: { getNodes: () => ReadonlyMap<unknown, unknown> };
      };

      const atoms = new Map<string, number>();

      for (const key of appAtomRegistry.getNodes().keys()) {
        // SAFETY: non-string registry keys are atoms, which carry an optional label tuple or string.
        const label = Predicate.isString(key)
          ? `key:${key.split(/[:/]/)[0]}`
          : ((key as { label?: readonly [string, ...unknown[]] | string }).label ?? "unlabeled");

        const name = Array.isArray(label) ? String(label[0]) : String(label);
        atoms.set(name, (atoms.get(name) ?? 0) + 1);
      }

      const fibers = new Map<string, number>();
      let fiberCount = 0;

      for (const root of roots)
        walk(root.current, null, (fiber) => {
          fiberCount += 1;
          const type = fiber.type;
          const name = Predicate.isString(type) ? type : (type?.displayName ?? type?.name ?? "");

          if (name) fibers.set(name, (fibers.get(name) ?? 0) + 1);

          return null;
        });

      const top = (map: Map<string, number>) =>
        Object.fromEntries([...map].sort((a, b) => b[1] - a[1]).slice(0, 25));

      return JSON.stringify({
        atomCount: appAtomRegistry.getNodes().size,
        fiberCount,
        atoms: top(atoms),
        fibers: top(fibers),
      });
    },
    /** The Hermes heap, after a full collection when this runtime exposes `gc`. */
    heap() {
      // SAFETY: Hermes exposes gc and HermesInternal when enabled; other runtimes leave them unset.
      const internal = globalThis as {
        gc?: () => void;
        HermesInternal?: { getInstrumentedStats?: () => Record<string, number> };
      };

      internal.gc?.();

      return JSON.stringify({
        bytes: internal.HermesInternal?.getInstrumentedStats?.().js_heapSize ?? null,
        collected: Predicate.isFunction(internal.gc),
      });
    },
  },
});
