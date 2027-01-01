import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowDefinitionFiles,
  WorkflowDefinitionProblem,
} from "@t3tools/contracts/workflow";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { ReactNode } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

type SaveResult =
  | {
      readonly _tag: "Success";
      readonly value: {
        readonly changed: boolean;
        readonly problems: ReadonlyArray<WorkflowDefinitionProblem>;
      };
    }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<Error> };

const state: {
  data: WorkflowDefinitionFiles | null;
  saves: Array<() => SaveResult>;
} = vi.hoisted(() => ({ data: null, saves: [] }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const permitted = Atom.make(true);

  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      saveWorkflowDefinition: {
        ...actual.serverEnvironment.saveWorkflowDefinition,
        permissionAtom: () => permitted,
      },
    },
  };
});

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  // SAFETY: the editor reads only data and error from its query result.
  useEnvironmentQuery: (() => ({
    data: state.data,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  // SAFETY: these tests only save, and each save is answered with a queued SaveResult.
  useAtomCommand: (() => async () => state.saves.shift()!()) as never,
}));

// The real editor highlights in workers; these tests only need its text and edits.
vi.mock("@pierre/diffs/edit", () => ({ Editor: vi.fn() }));

vi.mock("@pierre/diffs/react", () => ({
  EditProvider: ({ children }: { readonly children: ReactNode }) => children,
  Virtualizer: ({ children }: { readonly children: ReactNode }) => children,
  File: ({
    file,
    onEditChange,
  }: {
    readonly file: { readonly contents: string; readonly cacheKey: string };
    readonly onEditChange: (change: { readonly file: { readonly contents: string } }) => void;
  }) => (
    <textarea
      key={file.cacheKey}
      aria-label="Workflow source"
      defaultValue={file.contents}
      onChange={(event) => onEditChange({ file: { ...file, contents: event.target.value } })}
    />
  ),
}));

vi.mock("../DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { readonly children: ReactNode }) => children,
}));

vi.mock("../files/useEditableAfterHighlight", () => ({
  useEditableAfterHighlight: () => ({ ready: true, onPostRender: () => undefined }),
}));

import WorkflowDefinitionEditor from "./WorkflowDefinitionEditor";

const environmentId = EnvironmentId.make("local");

function setup(source: string) {
  state.saves = [];
  state.data = {
    directory: "/repo/.t3/workflows",
    single: false,
    files: [{ name: "ship.ts", source, workflows: [], problems: [] }],
    problems: [],
    revision: 1,
    problem: null,
  };
  const actions = document.createElement("div");
  document.body.append(actions);

  return {
    actions,
    [Symbol.dispose]: () => actions.remove(),
  };
}

function editor(actions: HTMLElement) {
  return (
    <WorkflowDefinitionEditor
      environmentId={environmentId}
      file="ship.ts"
      away={null}
      onOpen={() => undefined}
      actions={actions}
      grouped={false}
    />
  );
}

const refused = (message: string): SaveResult =>
  AsyncResult.success({ changed: false, problems: [{ message, line: 1 }] });

const failed = (message: string): SaveResult => AsyncResult.failure(Cause.fail(new Error(message)));

async function editAndSave(next: SaveResult, text: string) {
  state.saves.push(() => next);
  await userEvent.type(page.getByRole("textbox", { name: "Workflow source" }), text);
  await userEvent.click(page.getByRole("button", { name: "Save" }));
}

describe("WorkflowDefinitionEditor", () => {
  it("drops problems from an earlier save when a later save fails", async () => {
    using env = setup("old");
    await using _screen = await render(editor(env.actions));

    await editAndSave(refused("workflow is not defined"), " one");
    await expect.element(page.getByText("Not saved. Nothing changed on the server.")).toBeVisible();
    await editAndSave(failed("disk is full"), " two");

    await expect.element(page.getByText("Could not save")).toBeVisible();
    await expect
      .element(page.getByText("Not saved. Nothing changed on the server."))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("workflow is not defined")).not.toBeInTheDocument();
  });

  it("clears what earlier saves said when the person loads the changed file instead", async () => {
    using env = setup("old");
    await using screen = await render(editor(env.actions));

    await editAndSave(AsyncResult.success({ changed: true, problems: [] }), " saved");
    await expect.element(page.getByRole("status")).toHaveTextContent("Saved and running");
    await editAndSave(failed("disk is full"), " mine");
    await expect.element(page.getByText("Could not save")).toBeVisible();
    state.data = {
      ...state.data!,
      files: [{ name: "ship.ts", source: "theirs", workflows: [], problems: [] }],
      revision: 2,
    };
    await screen.rerender(editor(env.actions));
    await userEvent.click(page.getByRole("button", { name: "Load the file and drop my changes" }));

    await expect
      .element(page.getByRole("textbox", { name: "Workflow source" }))
      .toHaveValue("theirs");
    await expect.element(page.getByText("Could not save")).not.toBeInTheDocument();
    await expect.element(page.getByRole("status")).toBeEmptyDOMElement();
  });
});
