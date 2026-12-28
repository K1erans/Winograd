import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RunStatus,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { AddonEvent } from "./AddonBridge.ts";
import { toAddonEvents } from "./AddonBridgeLive.ts";
import { thread } from "./AddonHost.testkit.ts";

// SAFETY: events fill only the fields the mapping reads.
const fixture = <T>(value: DeepPartial<T>) => value as T;

const run = (threadId: string, id: string, status: OrchestrationV2RunStatus) =>
  fixture<OrchestrationV2DomainEvent>({
    type: "run.updated",
    threadId: ThreadId.make(threadId),
    payload: { id: RunId.make(id), status },
  });

const threadEvent = (
  type: "thread.created" | "thread.metadata-updated" | "thread.settled",
  threadId: string,
  worktreePath: string | null,
) =>
  fixture<OrchestrationV2DomainEvent>({
    type,
    threadId: ThreadId.make(threadId),
    payload: { worktreePath, branch: null },
  });

const describeEvent = (item: AddonEvent) => {
  switch (item.kind) {
    case "turn.completed":
      return `${item.kind}:${item.turnId}:${item.status}`;
    case "worktree.created":
      return `${item.kind}:${item.path}`;
    default:
      return `${item.kind}:${item.thread.id}`;
  }
};

it.effect("turns domain events into each add-on event once", () =>
  Effect.gen(function* () {
    const events = yield* toAddonEvents(
      Stream.make(
        threadEvent("thread.created", "t1", null),
        run("t1", "r1", "starting"),
        run("t1", "r1", "running"),
        run("t1", "r1", "waiting"),
        run("t1", "r1", "running"),
        run("t1", "r1", "cancelled"),
        run("t1", "r1", "cancelled"),
        threadEvent("thread.metadata-updated", "t1", "/wt/one"),
        threadEvent("thread.metadata-updated", "t1", "/wt/one"),
        // First seen after startup: its worktree is not new.
        threadEvent("thread.metadata-updated", "t2", "/wt/two"),
        threadEvent("thread.settled", "t1", "/wt/one"),
        run("gone", "r2", "running"),
      ),
      (id) => Effect.succeed(id === "gone" ? undefined : thread({ id })),
    ).pipe(Stream.runCollect);

    assert.deepEqual(events.map(describeEvent), [
      "thread.created:t1",
      "turn.started:t1",
      "turn.completed:r1:interrupted",
      "worktree.created:/wt/one",
      "thread.settled:t1",
    ]);
  }),
);
