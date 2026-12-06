import { EnvironmentId, ThreadId, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import type { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render, type Screen } from "../../../test/render";

type ThreadTitlesInput = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly threadIds: ReadonlyArray<string> };
};

type Reply =
  | { readonly _tag: "Success"; readonly value: Readonly<Record<string, string>> }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<Error> };

const { read, toast } = vi.hoisted(() => ({
  read: vi.fn<(input: ThreadTitlesInput) => Promise<Reply>>(),
  toast: vi.fn(),
}));

const childEnvironmentId = EnvironmentId.make("child-environment");
const childThreadId = ThreadId.make("child-thread");
const parentEnvironmentId = EnvironmentId.make("parent-environment");

// SAFETY: the panel reads only identity, lineage and delegation from the current thread.
const child = {
  id: childThreadId,
  title: "Child",
  lineage: { rootThreadId: childThreadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  delegatedFrom: {
    environmentId: parentEnvironmentId,
    threadId: ThreadId.make("parent-thread"),
    title: "Parent",
  },
} as OrchestrationV2ThreadShell;

vi.mock(import("../../state/orchestration"), async (original) => {
  const Effect = await import("effect/Effect");

  return {
    ...(await original()),
    // SAFETY: the panel calls only `run`, with a registry and the thread titles input.
    threadTitlesRead: {
      label: "thread-titles-read",
      run: (_registry: AtomRegistry.AtomRegistry, input: ThreadTitlesInput) =>
        Effect.promise(() => read(input)).pipe(
          Effect.flatMap((reply) =>
            Predicate.isTagged(reply, "Success")
              ? Effect.succeed(reply.value)
              : Effect.failCause(reply.cause),
          ),
        ),
    } as never,
  };
});

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadProjection: () => null,
  useThreadRelationshipShells: () => [child],
  // The parent is absent from this client's shell, as for a parent never loaded here.
  useQuietThreadShell: () => null,
}));

// SAFETY: the panel reads only the environment label.
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({ label: "Linked" })) as never,
}));

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();

  return { ...actual, toastManager: { ...actual.toastManager, add: toast } };
});

import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import { Predicate } from "effect";

const childPath = `/${childEnvironmentId}/${childThreadId}`;
const parentPath = `/${parentEnvironmentId}/parent-thread`;

const Reply = Data.taggedEnum<Reply>();
const live = Reply.Success({ value: { "parent-thread": "Parent" } });

// Renders the child's panel; each read of its parent answers with the next of `replies`.
function renderChild(...replies: ReadonlyArray<Reply | Promise<Reply>>) {
  read.mockReset();

  for (const reply of replies) read.mockImplementationOnce(async () => reply);
  toast.mockReset();

  return render(
    <ThreadRelationshipsPanel
      environmentId={childEnvironmentId}
      threadId={childThreadId}
      showLineage
      showSideChats={false}
    />,
    { router: childPath },
  );
}

const parentRow = (screen: Screen) => screen.getByRole("button", { name: /Parent/ });

it("opens a remote parent this client has not loaded", async () => {
  await using screen = await renderChild(live);
  await parentRow(screen).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(parentPath));
  expect(toast).not.toHaveBeenCalled();
});
