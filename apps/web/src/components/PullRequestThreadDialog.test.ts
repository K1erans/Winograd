import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import type { BeginVcsActionInput, VcsActionTarget } from "@t3tools/client-runtime/state/vcs";
import * as Cause from "effect/Cause";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface DialogTestState {
  canOperate: boolean;
  canWriteSourceControl: boolean;
  hookValues: unknown[];
  hookIndex: number;
  tracks: number;
  resets: number;
  manager: { operation: string | null; error: null; isRunning: boolean };
  interrupted: boolean;
  pendingResponse: Promise<void> | undefined;
  openChanges: boolean[];
  checkouts: string[];
  setupScripts: number;
  prepared: { branch: string; worktreePath: string | null }[];
}

const state = vi.hoisted((): DialogTestState => ({
  canOperate: false,
  canWriteSourceControl: true,
  hookValues: [],
  hookIndex: 0,
  tracks: 0,
  resets: 0,
  manager: { operation: null, error: null, isRunning: false },
  interrupted: false,
  pendingResponse: undefined,
  openChanges: [],
  checkouts: [],
  setupScripts: 0,
  prepared: [],
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <F>(callback: F) => callback,
  useMemo: <T>(factory: () => T) => factory(),
  useState: <S>(initial: S) => {
    const index = state.hookIndex++;

    if (index === state.hookValues.length) state.hookValues.push(initial);

    return [state.hookValues[index], (value: S) => (state.hookValues[index] = value)];
  },
  useRef: <T>(current: T) => ({ current }),
  useEffect: () => {},
}));

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT:
    () =>
    (text: string, values: Record<string, string | number> = {}) =>
      text.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key])),
  useMessages: () => (text: string) => text,
  T: ({ children }: { children: ReactNode }) => children,
  Var: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@tanstack/react-pacer", () => ({
  useDebouncedValue: <T>(value: T) => [value, { state: { isPending: false } }],
}));

vi.mock("~/state/session", () => ({
  useEnvironmentScope: (_environmentId: EnvironmentId, scope: string) =>
    scope === AuthOrchestrationOperateScope
      ? state.canOperate
      : scope === AuthSourceControlWriteScope && state.canWriteSourceControl,
  readEnvironmentScope: (_environmentId: EnvironmentId, scope: string) =>
    scope === AuthOrchestrationOperateScope
      ? state.canOperate
      : scope === AuthSourceControlWriteScope && state.canWriteSourceControl,
}));

vi.mock("~/state/sourceControlActions", async () => {
  const { usePreparePullRequestThreadAction } = await vi.importActual<
    typeof import("~/state/sourceControlActions")
  >("~/state/sourceControlActions");

  return {
    readCachedPullRequestResolution: () => null,
    usePullRequestResolutionState: () => ({
      data: { pullRequest: { number: 123, title: "Pull request", state: "open" } },
    }),
    usePreparePullRequestThreadAction,
  };
});

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.manager }));

vi.mock("~/rpc/atomRegistry", () => ({ appAtomRegistry: {} }));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: <C>(command: C) => command,
}));

vi.mock("~/state/sourceControl", () => ({ sourceControlEnvironment: {} }));

vi.mock("~/state/git", () => ({
  gitEnvironment: {
    preparePullRequestThread: async ({
      input: { mode, threadId },
    }: {
      input: { mode: string; threadId?: string };
    }) => {
      state.checkouts.push(mode);

      if (mode === "worktree" && threadId) state.setupScripts += 1;
      await state.pendingResponse;

      if (state.interrupted) return AsyncResult.failure(Cause.interrupt());

      return AsyncResult.success({
        branch: "feature/pr",
        worktreePath: mode === "worktree" ? "/worktree" : null,
        isOnPullRequestHead: true,
      });
    },
  },
}));

vi.mock("~/lib/utils", () => ({ cn: () => "" }));

vi.mock("~/state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));

vi.mock("~/state/vcs", () => ({
  vcsEnvironment: { status: () => null },
  vcsActionManager: {
    stateAtom: () => "vcs-state",
    track: <A>(
      _registry: AtomRegistry.AtomRegistry,
      _target: VcsActionTarget,
      _input: BeginVcsActionInput,
      execute: () => A,
    ) => {
      state.tracks += 1;

      return execute();
    },
    resetError: () => state.resets++,
  },
}));

vi.mock("./ui/button", () => ({ Button: "Button" }));

vi.mock("./ui/input", () => ({ Input: "Input" }));

vi.mock("./ui/spinner", () => ({ Spinner: "Spinner" }));

vi.mock("./ui/toast", () => ({ toastManager: { add: vi.fn() } }));

vi.mock("./ui/dialog", () => ({
  Dialog: "Dialog",
  DialogDescription: "DialogDescription",
  DialogFooter: "DialogFooter",
  DialogHeader: "DialogHeader",
  DialogPanel: "DialogPanel",
  DialogPopup: "DialogPopup",
  DialogTitle: "DialogTitle",
}));

import { PullRequestThreadDialog } from "./PullRequestThreadDialog";

type DialogAction = () => Promise<void> | void;

function findAction(node: ReactNode, label: string): DialogAction | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const action = findAction(child, label);

      if (action) return action;
    }

    return null;
  }

  if (!isValidElement<{ children?: ReactNode; onClick?: DialogAction }>(node)) return null;

  if (node.props.children === label) return node.props.onClick ?? null;

  return findAction(node.props.children, label);
}

function renderDialog() {
  state.hookIndex = 0;

  return PullRequestThreadDialog({
    open: true,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    cwd: "/repo",
    initialReference: "123",
    onOpenChange: (open) => state.openChanges.push(open),
    onPrepared: (input) => {
      state.prepared.push(input);
    },
  });
}

function prepareAction(label: "Local" | "Worktree") {
  const action = findAction(renderDialog(), label);

  if (!action) throw new Error(`${label} action missing`);

  return action;
}

describe("pull request worktree permissions", () => {
  beforeEach(() => {
    state.canOperate = false;
    state.canWriteSourceControl = true;
    state.hookValues = [];
    state.hookIndex = 0;
    state.tracks = 0;
    state.resets = 0;
    state.manager = { operation: null, error: null, isRunning: false };
    state.interrupted = false;
    state.pendingResponse = undefined;
    state.openChanges = [];
    state.checkouts = [];
    state.setupScripts = 0;
    state.prepared = [];
  });

  it("rechecks task permission before invoking a retained worktree action", async () => {
    state.canOperate = true;
    const prepare = prepareAction("Worktree");
    state.canOperate = false;
    await prepare();

    expect(state.checkouts).toEqual([]);
    expect(state.setupScripts).toBe(0);
  });
});
