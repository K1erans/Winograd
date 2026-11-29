import {
  EnvironmentId,
  ProjectId,
  PullRequestReviewGuideRun,
  type PullRequestRef,
  type PullRequestReviewGuideResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { guideRunKey, useGuideRunStore } from "./guideRunStore";
import { startGuideRunNotifications } from "./PullRequestGuideRunCoordinator";

const guides: { family?: (key: string) => ReturnType<typeof guideAtom> } = vi.hoisted(() => ({}));

vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      // SAFETY: the coordinator only reads the atom the reviewGuide family returns for a target.
      reviewGuide: ((target: { environmentId: string; input: PullRequestRef }) =>
        guides.family?.(`${target.environmentId}:${target.input.number}`)) as never,
    },
  };
});

const guideAtom = Atom.family((_key: string) =>
  Atom.make<AsyncResult.AsyncResult<PullRequestReviewGuideResult, never>>(AsyncResult.initial()),
);

guides.family = guideAtom;

const environmentId = EnvironmentId.make("env-1");

function reference(number: number): PullRequestRef {
  return { projectId: ProjectId.make("project-1"), repository: "acme/app", number };
}

const [RunningGuideRun, FailedGuideRun] = PullRequestReviewGuideRun.members;

const running: PullRequestReviewGuideResult = {
  guide: null,
  run: RunningGuideRun.make({ headSha: "head", startedAt: "2026-10-01T00:00:00.000Z" }),
  currentHeadSha: null,
};

const idle: PullRequestReviewGuideResult = { guide: null, run: null, currentHeadSha: null };

function setup() {
  useGuideRunStore.setState({ watches: {} });
  const registry = AtomRegistry.make();
  const refresh = vi.spyOn(registry, "refresh");

  const refreshed = () =>
    refresh.mock.calls.flatMap(([atom]) =>
      [1, 2].flatMap((number) =>
        atom === guideAtom(`${environmentId}:${number}`) ? [String(number)] : [],
      ),
    );

  // SAFETY: the coordinator only calls the router's navigate, which this fake provides.
  const stop = startGuideRunNotifications(registry, { navigate: vi.fn() } as never);

  const watch = (number: number, since = 0) =>
    useGuideRunStore.getState().watch({
      environmentId,
      reference: reference(number),
      title: null,
      previousGuideAt: null,
      previousFailedAt: null,
      since,
    });

  return { registry, refreshed, stop, watch };
}

it("polls each watched run once, however often the watches change", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, refreshed, stop, watch } = setup();
  registry.set(guideAtom(`${environmentId}:1`), AsyncResult.success(running));
  registry.set(guideAtom(`${environmentId}:2`), AsyncResult.success(running));
  watch(1);
  watch(2);
  vi.advanceTimersByTime(5_000);
  expect(refreshed().toSorted()).toEqual(["1", "2"]);
  stop();
});

it("does not keep polling a run that settles on its first read", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, refreshed, stop, watch } = setup();
  // Long unseen and not running: the first read retires the watch.
  registry.set(guideAtom(`${environmentId}:1`), AsyncResult.success(idle));
  watch(1, 0);
  expect(useGuideRunStore.getState().watches[guideRunKey(environmentId, reference(1))]).toBe(
    undefined,
  );
  vi.advanceTimersByTime(5_000);
  expect(refreshed()).toEqual([]);
  stop();
});

it("does not report the previous run's failure when a Running answer starts a watch", () => {
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers();
  const { registry, stop } = setup();
  const atom = guideAtom(`${environmentId}:1`);
  const key = guideRunKey(environmentId, reference(1));
  registry.set(
    atom,
    AsyncResult.success({
      guide: null,
      run: FailedGuideRun.make({
        headSha: "head",
        failedAt: "2026-10-01T00:00:00.000Z",
        detail: "old failure",
      }),
      currentHeadSha: null,
    }),
  );
  // What the reviewGuide answer handler does before the Running answer replaces the atom's value.
  useGuideRunStore.getState().watch({
    environmentId,
    reference: reference(1),
    title: null,
    previousGuideAt: null,
    previousFailedAt: null,
    since: 0,
    answeredRunning: true,
  });
  expect(useGuideRunStore.getState().watches[key]).toBeDefined();
  registry.set(atom, AsyncResult.success(running));
  expect(useGuideRunStore.getState().watches[key]).toBeDefined();
  registry.set(atom, AsyncResult.success(idle));
  expect(useGuideRunStore.getState().watches[key]).toBe(undefined);
  stop();
});
