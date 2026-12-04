import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { newDraftId } from "~/lib/utils";
import { draftProjectChoiceAtom } from "~/components/chat/chatViewSend";
import { createScratchProjectActions } from "./useScratchProject";

vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: vi.fn(async () => ({
    _tag: "Success",
    value: { environmentId: "local", id: "scratch" },
  })),
}));

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const other = EnvironmentId.make("other");

function scratchEnvironment(environmentId: EnvironmentId, scratchWorkspaceRoot: string | null) {
  // SAFETY: the scratch project logic reads only these connection and server config fields.
  return {
    environmentId,
    connection: { phase: "connected" },
    serverConfig: { scratchWorkspaceRoot },
  } as never;
}

function actions(
  primary: EnvironmentId | null,
  localRoot: string | null,
  remoteRoot: string | null = "/remote/scratch",
) {
  const environments = [
    scratchEnvironment(local, localRoot),
    scratchEnvironment(remote, remoteRoot),
    scratchEnvironment(other, "/other/scratch"),
  ];

  return createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => primary,
    registry: AtomRegistry.make(),
    handleNewThread: async () => null,
  });
}

describe("scratchEnvironmentId", () => {
  it("prefers the primary environment over the one on screen", () => {
    expect(actions(local, "/local/scratch").scratchEnvironmentId(remote)).toBe(local);
    expect(actions(local, "/local/scratch").scratchEnvironmentId(null)).toBe(local);
  });

  it("falls back when the primary environment offers no scratch root", () => {
    expect(actions(local, null).scratchEnvironmentId(remote)).toBe(remote);
    expect(actions(null, null).scratchEnvironmentId(remote)).toBe(remote);
    expect(actions(null, null, null).scratchEnvironmentId(remote)).toBe(other);
    expect(actions(local, null).scratchEnvironmentId(null)).toBeNull();
  });
});

describe("startScratchThread", () => {
  const threadId = ThreadId.make("draft-thread");
  const routeKey = scopedThreadKey(scopeThreadRef(local, threadId));

  function startWith(choice?: Parameters<ReturnType<typeof actions>["startScratchThread"]>[1]) {
    const registry = AtomRegistry.make();
    const handleNewThread = vi.fn(async () => ({ draftId: newDraftId(), threadId }));

    const started = createScratchProjectActions({
      environments: () => [scratchEnvironment(local, "/local/scratch")],
      primaryEnvironmentId: () => local,
      registry,
      handleNewThread,
    });

    return { registry, handleNewThread, run: () => started.startScratchThread(local, choice) };
  }

  it("leaves a plain start as a chat", async () => {
    const { registry, run } = startWith();
    await run();
    expect(registry.get(draftProjectChoiceAtom(routeKey))).toEqual({ kind: "chat" });
  });

  it("opts the draft into the choice under the draft's route key", async () => {
    const { registry, handleNewThread, run } = startWith({ kind: "auto" });
    await run();
    expect(handleNewThread).toHaveBeenCalledOnce();
    expect(registry.get(draftProjectChoiceAtom(routeKey))).toEqual({ kind: "auto" });
  });
});
