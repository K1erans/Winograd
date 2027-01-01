import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrganizeGroupId,
  type OrganizeAcceptInput,
  type OrganizeBoard,
  type OrganizeEditInput,
  type OrganizePreview,
  type OrganizeUndoInput,
} from "@t3tools/contracts/organize";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createOrganizeEnvironmentAtoms } from "./organize.ts";

function partialFake<T>(fake: Partial<T>): T {
  // SAFETY: the fake stubs only the members the code under test reads.
  return fake as T;
}

type Fixture<T> = T extends object ? { readonly [K in keyof T]?: Fixture<T[K]> } : T;

function fixture<T>(value: Fixture<T>): T {
  // SAFETY: fixtures set only the fields the code under test reads; the rest stay unread.
  return value as T;
}

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const GROUP_ID = OrganizeGroupId.make("group-1");
const BOARD: OrganizeBoard = { sweep: null, groups: [] };

type SentInput =
  | OrganizeEditInput
  | OrganizeAcceptInput
  | OrganizeUndoInput
  | Readonly<Record<string, never>>;

const makeHarness = Effect.fn("TestOrganize.makeHarness")(function* () {
  const calls: Array<{ readonly tag: string; readonly input: SentInput }> = [];
  const boards = yield* Queue.unbounded<OrganizeBoard>();
  let previewChatCount = 0;

  const answer =
    <A>(tag: string, result: () => A) =>
    (input: SentInput) =>
      Effect.sync(() => {
        calls.push({ tag, input });

        return result();
      });

  const client = fixture<RpcSession["client"]>({
    [WS_METHODS.organizeSubscribe]: (input: SentInput) => {
      calls.push({ tag: WS_METHODS.organizeSubscribe, input });

      return Stream.fromQueue(boards);
    },
    [WS_METHODS.organizePreview]: answer(WS_METHODS.organizePreview, (): OrganizePreview => ({
      readiness: "ready",
      lookbackDays: 30,
      chatCount: previewChatCount++,
      leftOut: 0,
    })),
    [WS_METHODS.organizeSweep]: answer(WS_METHODS.organizeSweep, () => ({
      started: true,
      readiness: "ready" as const,
    })),
    [WS_METHODS.organizeEdit]: answer(WS_METHODS.organizeEdit, () => ({})),
    [WS_METHODS.organizeAccept]: answer(WS_METHODS.organizeAccept, () => ({ results: [] })),
    [WS_METHODS.organizeUndo]: answer(WS_METHODS.organizeUndo, () => ({
      returned: 0,
      skipped: [],
    })),
  });

  const supervisor = EnvironmentSupervisor.of(
    partialFake<EnvironmentSupervisor["Service"]>({
      target: fixture<EnvironmentSupervisor["Service"]["target"]>({
        environmentId: ENVIRONMENT_ID,
        label: "Test",
      }),
      session: yield* SubscriptionRef.make(Option.some(fixture<RpcSession>({ client }))),
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
      }),
    }),
  );

  const organize = createOrganizeEnvironmentAtoms(
    Atom.runtime(
      Layer.succeed(
        EnvironmentRegistry,
        partialFake<EnvironmentRegistry["Service"]>({
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor, supervisor),
        }),
      ),
    ),
  );

  const registry = yield* Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make()),
    (registry) => Effect.sync(() => registry.dispose()),
  );

  registry.set(
    sessions(ENVIRONMENT_ID),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    }),
  );

  return { organize, registry, calls, boards };
});

describe("organize atoms", () => {
  it.effect("follows the board stream", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const seen = yield* Queue.unbounded<OrganizeBoard>();

      h.registry.subscribe(h.organize.board({ environmentId: ENVIRONMENT_ID, input: {} }), (r) => {
        if (AsyncResult.isSuccess(r)) Queue.offerUnsafe(seen, r.value);
      });

      yield* Queue.offer(h.boards, BOARD);
      expect(yield* Queue.take(seen)).toEqual(BOARD);
      expect(h.calls).toEqual([{ tag: WS_METHODS.organizeSubscribe, input: {} }]);
    }),
  );

  it.effect("sends each command to its method", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const target = <I>(input: I) => ({ environmentId: ENVIRONMENT_ID, input });

      const edit = {
        type: "moveChat" as const,
        threadId: ThreadId.make("thread-1"),
        toGroupId: null,
      };

      yield* h.organize.edit.run(h.registry, target(edit));
      yield* h.organize.accept.run(h.registry, target({ groupIds: [GROUP_ID] }));
      yield* h.organize.undo.run(h.registry, target({ groupId: GROUP_ID }));

      expect(h.calls).toEqual([
        { tag: WS_METHODS.organizeEdit, input: edit },
        { tag: WS_METHODS.organizeAccept, input: { groupIds: [GROUP_ID] } },
        { tag: WS_METHODS.organizeUndo, input: { groupId: GROUP_ID } },
      ]);
    }),
  );

  it.effect("reads the preview again after a sweep starts", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const preview = h.organize.preview({ environmentId: ENVIRONMENT_ID, input: {} });
      h.registry.mount(preview);
      const read = AtomRegistry.getResult(h.registry, preview, { suspendOnWaiting: true });

      expect((yield* read).chatCount).toBe(0);
      yield* h.organize.sweep.run(h.registry, { environmentId: ENVIRONMENT_ID, input: {} });
      expect((yield* read).chatCount).toBe(1);
      expect(h.calls.map((call) => call.tag)).toEqual([
        WS_METHODS.organizePreview,
        WS_METHODS.organizeSweep,
        WS_METHODS.organizePreview,
      ]);
    }),
  );

  it.effect("reads the preview again each time the page mounts it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const preview = h.organize.preview({ environmentId: ENVIRONMENT_ID, input: {} });
      const read = AtomRegistry.getResult(h.registry, preview, { suspendOnWaiting: true });

      const mount = Effect.gen(function* () {
        const unmount = h.registry.mount(preview);
        yield* Effect.yieldNow;
        const value = yield* read;
        unmount();
        yield* Effect.yieldNow;

        return value.chatCount;
      });

      expect(yield* mount).toBe(0);
      // The settings that change the preview are on another page, so returning remounts it.
      expect(yield* mount).toBe(1);
    }),
  );

  it.effect("reads the preview again after an accept or an undo", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const preview = h.organize.preview({ environmentId: ENVIRONMENT_ID, input: {} });
      h.registry.mount(preview);
      const read = AtomRegistry.getResult(h.registry, preview, { suspendOnWaiting: true });
      const target = <I>(input: I) => ({ environmentId: ENVIRONMENT_ID, input });

      expect((yield* read).chatCount).toBe(0);
      yield* h.organize.accept.run(h.registry, target({ groupIds: [GROUP_ID] }));
      expect((yield* read).chatCount).toBe(1);
      yield* h.organize.undo.run(h.registry, target({ groupId: GROUP_ID }));
      expect((yield* read).chatCount).toBe(2);
    }),
  );
});
