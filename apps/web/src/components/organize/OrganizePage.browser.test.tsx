import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrganizeGroupId,
  type OrganizeBoard,
  type OrganizeChat,
  type OrganizeGroup,
  type OrganizePreview,
  type OrganizeSweepStatus,
} from "@t3tools/contracts/organize";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi, type Mock } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("environment-organize");

type CommandName = "sweep" | "edit" | "accept" | "undo";

interface MockState {
  board: OrganizeBoard | null;
  boardFailed: boolean;
  boardListeners: Set<() => void>;
  previewAtom: Atom.Atom<AsyncResult.AsyncResult<OrganizePreview, unknown>> | null;
  allowedAtom: Atom.Atom<boolean> | null;
  /** Each server's organize capability; the app knows only these servers. */
  servers: Map<string, boolean>;
  projects: ReadonlyArray<EnvironmentProject>;
  sweep: Mock;
  edit: Mock;
  accept: Mock;
  undo: Mock;
}

const state = vi.hoisted((): MockState => ({
  board: null,
  boardFailed: false,
  boardListeners: new Set(),
  previewAtom: null,
  allowedAtom: null,
  servers: new Map(),
  projects: [],
  sweep: vi.fn(),
  edit: vi.fn(),
  accept: vi.fn(),
  undo: vi.fn(),
}));

vi.mock("../../state/organize", async () => {
  const { useSyncExternalStore } = await import("react");

  const subscribe = (listener: () => void) => {
    state.boardListeners.add(listener);

    return () => state.boardListeners.delete(listener);
  };

  const command = (name: CommandName) => ({ name, permissionAtom: () => state.allowedAtom });

  return {
    organizeEnvironment: {
      preview: () => state.previewAtom,
      sweep: command("sweep"),
      edit: command("edit"),
      accept: command("accept"),
      undo: command("undo"),
    },
    useOrganizeBoard: () => useSyncExternalStore(subscribe, () => state.board),
    useOrganizeBoardFailed: () => state.boardFailed,
    useOrganizeSupported: (id: string) => state.servers.get(id) === true,
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly name: CommandName }) => state[command.name],
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: () => state.projects,
  useServerConfigs: () =>
    new Map(
      [...state.servers].map(([id, organize]) => [
        EnvironmentId.make(id),
        // SAFETY: the page reads only the organize capability of a server config.
        { environment: { capabilities: { organize } } } as EnvironmentServerConfig,
      ]),
    ),
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePrimaryEnvironmentId: () => environmentId,
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online",
    // SAFETY: the page reads only the id and label of an environment.
    environments: [...state.servers.keys()].map(
      (id) => ({ environmentId: EnvironmentId.make(id), label: id }) as never,
    ),
    presentationById: new Map(),
  }),
}));

import { OrganizePage } from "./OrganizePage";

const chat = (id: string, title: string, extra: Partial<OrganizeChat> = {}): OrganizeChat => ({
  threadId: ThreadId.make(id),
  title,
  state: "proposed",
  ...extra,
});

const projectGroup = (id: string, projectId: string, chats: ReadonlyArray<OrganizeChat>) =>
  ({
    id: OrganizeGroupId.make(id),
    target: { kind: "project", projectId: ProjectId.make(projectId) },
    status: "proposed",
    acceptedProjectId: null,
    unseen: false,
    chats,
    canUndo: false,
  }) satisfies OrganizeGroup;

const newGroup = (id: string, name: string, chats: ReadonlyArray<OrganizeChat>) =>
  ({
    id: OrganizeGroupId.make(id),
    target: { kind: "new", name, parentProjectId: null },
    status: "proposed",
    acceptedProjectId: null,
    unseen: false,
    chats,
    canUndo: false,
  }) satisfies OrganizeGroup;

const project = (id: string, title: string, parentProjectId?: string): EnvironmentProject =>
  // SAFETY: the page reads only these fields of a project.
  ({
    environmentId,
    id: ProjectId.make(id),
    title,
    workspaceRoot: `/work/${id}`,
    parentProjectId: parentProjectId === undefined ? null : ProjectId.make(parentProjectId),
  }) as EnvironmentProject;

const co510 = projectGroup("g-co510", "p-co510", [
  chat("t-essay", "Essay outline"),
  chat("t-notes", "Lecture notes", { note: "Thread is still working." }),
]);

const beds = newGroup("g-beds", "Garden beds", [
  chat("t-soil", "Soil mix"),
  chat("t-seeds", "Seed order"),
  chat("t-water", "Watering plan"),
]);

const reviewBoard = (
  groups: ReadonlyArray<OrganizeGroup> = [co510, beds],
  sweep: Partial<OrganizeSweepStatus> = {},
): OrganizeBoard => ({
  sweep: {
    state: "done",
    startedAt: "2026-12-07T10:00:00.000Z",
    finishedAt: "2026-12-07T10:01:00.000Z",
    lookbackDays: 30,
    total: 12,
    checked: 12,
    leftOut: 0,
    ...sweep,
  },
  groups,
});

const preview = (extra: Partial<OrganizePreview> = {}): OrganizePreview => ({
  readiness: "ready",
  lookbackDays: 30,
  chatCount: 12,
  leftOut: 0,
  ...extra,
});

function setBoard(board: OrganizeBoard) {
  state.board = board;

  for (const listener of state.boardListeners) listener();
}

function setup(input: { board?: OrganizeBoard | null; preview?: OrganizePreview } = {}) {
  state.board = input.board === undefined ? reviewBoard() : input.board;
  state.boardFailed = false;
  state.previewAtom = Atom.make(AsyncResult.success(input.preview ?? preview()));
  state.allowedAtom = Atom.make(true);
  state.servers = new Map([[environmentId, true]]);
  state.projects = [
    project("p-college", "College"),
    project("p-co510", "CO510", "p-college"),
    project("p-garden", "Garden"),
  ];

  for (const command of [state.sweep, state.edit, state.accept, state.undo]) {
    command.mockReset();
    command.mockReturnValue(new Promise(() => {}));
  }
}

const group = (screen: { getByRole: Locator["getByRole"] }, name: string) =>
  screen.getByRole("region", { name, exact: true });

const pointer = (type: string, at: { x: number; y: number }) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    isPrimary: true,
    pointerId: 1,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: at.x,
    clientY: at.y,
  });

const centerOf = (element: Element) => {
  const rect = element.getBoundingClientRect();

  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
};

const rowOf = (region: Locator, title: string) =>
  region.getByRole("listitem").filter({ hasText: title });

const handleOf = (region: Locator, title: string) =>
  rowOf(region, title).getByTestId("organize-drag-handle");

/** Presses a chat's handle, waits for the lifted copy, moves over `target` until it lights up, and drops. */
async function dragChat(handle: Locator, target: Locator) {
  const start = centerOf(handle.element());
  handle.element().dispatchEvent(pointer("pointerdown", start));
  document.dispatchEvent(pointer("pointermove", { x: start.x + 12, y: start.y + 12 }));
  await expect.element(page.getByTestId("organize-drag-overlay")).toBeVisible();

  const end = centerOf(target.element());
  document.dispatchEvent(pointer("pointermove", end));
  await expect.element(target).toHaveAttribute("data-drop-over", "true");
  document.dispatchEvent(pointer("pointerup", end));
}

it("names project groups by their path and new groups by an editable name", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(group(screen, "College / CO510")).toBeVisible();
  await expect
    .element(group(screen, "Garden beds").getByRole("textbox", { name: "Project name" }))
    .toHaveValue("Garden beds");
  await expect
    .element(group(screen, "College / CO510").getByRole("textbox"))
    .not.toBeInTheDocument();
});

it("moves a dragged chat to the group it is dropped on", async () => {
  setup();
  state.edit.mockResolvedValue(AsyncResult.success({}));
  await using screen = await render(<OrganizePage environment={undefined} />);

  await dragChat(
    handleOf(group(screen, "Garden beds"), "Soil mix"),
    group(screen, "College / CO510"),
  );

  await vi.waitFor(() =>
    expect(state.edit).toHaveBeenCalledWith({
      environmentId,
      input: { type: "moveChat", threadId: "t-soil", toGroupId: "g-co510" },
    }),
  );
});

it("leaves a chat dropped on Leave in Chats where it is", async () => {
  setup();
  state.edit.mockResolvedValue(AsyncResult.success({}));
  await using screen = await render(<OrganizePage environment={undefined} />);

  await dragChat(
    handleOf(group(screen, "College / CO510"), "Essay outline"),
    group(screen, "Leave in Chats"),
  );

  await vi.waitFor(() =>
    expect(state.edit).toHaveBeenCalledWith({
      environmentId,
      input: { type: "moveChat", threadId: "t-essay", toGroupId: null },
    }),
  );
});

it("moves a chat from its Move to menu, which lists the other groups and Chats", async () => {
  setup();
  state.edit.mockResolvedValue(AsyncResult.success({}));
  await using screen = await render(<OrganizePage environment={undefined} />);

  await screen.getByRole("button", { name: "Move Soil mix to…" }).click();

  await expect.element(page.getByRole("menuitem", { name: "College / CO510" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Leave in Chats" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Garden beds" })).not.toBeInTheDocument();

  await page.getByRole("menuitem", { name: "College / CO510" }).click();

  expect(state.edit).toHaveBeenCalledWith({
    environmentId,
    input: { type: "moveChat", threadId: "t-soil", toGroupId: "g-co510" },
  });
});

it("renames a new group with the trimmed name on Enter", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  const name = group(screen, "Garden beds").getByRole("textbox", { name: "Project name" });
  await name.fill("  Raised beds  ");
  await userEvent.keyboard("{Enter}");

  expect(state.edit).toHaveBeenCalledWith({
    environmentId,
    input: { type: "rename", groupId: "g-beds", name: "Raised beds" },
  });
});

it("puts a new group under the parent picked by path", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  await group(screen, "Garden beds").getByRole("combobox", { name: "Parent project" }).click();
  await expect.element(page.getByRole("option", { name: "No parent" })).toBeVisible();
  await page.getByRole("option", { name: "College / CO510" }).click();

  expect(state.edit).toHaveBeenCalledWith({
    environmentId,
    input: { type: "setParent", groupId: "g-beds", parentProjectId: "p-co510" },
  });
});

it("drops a group", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  await group(screen, "Garden beds").getByRole("button", { name: "Drop" }).click();

  expect(state.edit).toHaveBeenCalledWith({
    environmentId,
    input: { type: "reject", groupId: "g-beds" },
  });
});

it("accepts one group and shows what moved and what was skipped on it", async () => {
  setup();
  state.accept.mockResolvedValue(
    AsyncResult.success({
      results: [
        {
          groupId: OrganizeGroupId.make("g-co510"),
          moved: 1,
          skipped: [{ threadId: ThreadId.make("t-notes"), reason: "Thread is still working." }],
        },
      ],
    }),
  );
  await using screen = await render(<OrganizePage environment={undefined} />);

  await group(screen, "College / CO510").getByRole("button", { name: "Accept" }).click();

  expect(state.accept).toHaveBeenCalledWith({ environmentId, input: { groupIds: ["g-co510"] } });
  await expect.element(group(screen, "College / CO510")).toMatchTextContent("Moved 1 chat.");
  await expect
    .element(group(screen, "College / CO510"))
    .toMatchTextContent("Lecture notes: Thread is still working.");
});

it("accepts every proposed group at once", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  await screen.getByRole("button", { name: "Accept all" }).click();

  expect(state.accept).toHaveBeenCalledWith({
    environmentId,
    input: { groupIds: ["g-co510", "g-beds"] },
  });
});

it("marks a chat that can't move now with the server's reason", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  const row = group(screen, "College / CO510").getByRole("listitem").filter({
    hasText: "Lecture notes",
  });

  await expect.element(row).toMatchTextContent("Can't move now");
  await expect.element(row).toMatchTextContent("Thread is still working.");
  await expect
    .element(group(screen, "College / CO510").getByRole("listitem").filter({ hasText: "Essay" }))
    .not.toMatchTextContent("Can't move now");
});

it("undoes an accepted group and shows how many chats went back", async () => {
  const done: OrganizeGroup = {
    ...beds,
    status: "accepted",
    acceptedProjectId: ProjectId.make("p-beds"),
    chats: beds.chats.map((entry) => ({ ...entry, state: "moved" as const })),
    canUndo: true,
  };

  setup({ board: reviewBoard([done]) });
  state.undo.mockResolvedValue(AsyncResult.success({ returned: 3, skipped: [], notes: [] }));
  await using screen = await render(<OrganizePage environment={undefined} />);

  await group(screen, "Garden beds").getByRole("button", { name: "Undo" }).click();

  expect(state.undo).toHaveBeenCalledWith({ environmentId, input: { groupId: "g-beds" } });
  await expect
    .element(group(screen, "Garden beds"))
    .toMatchTextContent("Returned 3 chats to Chats.");
});

it("says what a sweep will send and starts one", async () => {
  setup({ board: { sweep: null, groups: [] }, preview: preview({ leftOut: 8 }) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect
    .element(
      screen.getByText(
        "Jev will look at 12 chats from the last 30 days. It sees their titles and first messages.",
      ),
    )
    .toBeVisible();
  await expect.element(screen.getByText("8 older chats are left out.")).toBeVisible();

  await screen.getByRole("button", { name: "Start" }).click();

  expect(state.sweep).toHaveBeenCalledWith({ environmentId, input: {} });
});

it("says when the server has no Organize", async () => {
  setup();
  state.servers.set(environmentId, false);
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect
    .element(
      screen.getByText("This server doesn't support Organize. Update it to organize its chats."),
    )
    .toBeVisible();
});

it.each([
  ["disabled", "Organize asks Jev, and chat routing is off."],
  ["missingKey", "Organize needs a TypeSafe API key."],
  ["unavailable", "Jev couldn't be reached."],
] as const)(
  "explains a %s readiness, links to the setting and offers no Start",
  async (readiness, text) => {
    setup({ board: { sweep: null, groups: [] }, preview: preview({ readiness }) });
    await using screen = await render(<OrganizePage environment={undefined} />);

    await expect.element(screen.getByText(text, { exact: false })).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Chat routing settings" }))
      .toHaveAttribute("href", "/settings/chat#chat-routing");
    await expect.element(screen.getByRole("button", { name: "Start" })).not.toBeInTheDocument();
  },
);

it("explains a rejected key after a sweep stops and keeps what it found", async () => {
  setup({ board: reviewBoard(undefined, { state: "stopped", skipped: "keyRejected" }) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect
    .element(screen.getByText("TypeSafe rejected the API key.", { exact: false }))
    .toBeVisible();
  await expect
    .element(screen.getByText("Jev kept the groups it found before it stopped."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Chat routing settings" }))
    .toHaveAttribute("href", "/settings/chat#chat-routing");
  await expect.element(group(screen, "College / CO510")).toBeVisible();
});

it("shows progress while a sweep runs and locks the groups", async () => {
  setup({ board: reviewBoard(undefined, { state: "running", finishedAt: null, checked: 3 }) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(screen.getByText("Looked at 3 of 12 chats")).toBeVisible();
  await expect
    .element(group(screen, "College / CO510").getByRole("button", { name: "Accept" }))
    .toBeDisabled();
  await expect
    .element(group(screen, "Garden beds").getByRole("textbox", { name: "Project name" }))
    .toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Accept all" })).toBeDisabled();
});

it("shows a command's error in an alert", async () => {
  setup();
  state.edit.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("That group is no longer on the board."))),
  );
  await using screen = await render(<OrganizePage environment={undefined} />);

  await group(screen, "Garden beds").getByRole("button", { name: "Drop" }).click();

  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("That group is no longer on the board.");
});

it("marks unseen groups seen when the page opens", async () => {
  setup({ board: reviewBoard([{ ...beds, unseen: true }]) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(group(screen, "Garden beds")).toBeVisible();
  expect(state.edit).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { type: "markSeen" },
  });
});

const other = EnvironmentId.make("environment-old");

it("opens the default server's board when the address names a server the app doesn't know", async () => {
  setup();
  await using screen = await render(<OrganizePage environment="no-such-server" />);

  await expect.element(group(screen, "College / CO510")).toBeVisible();
});

it("offers the servers with Organize from a named server without it", async () => {
  setup();
  state.servers.set(other, false);
  await using screen = await render(<OrganizePage environment={other} />);

  await expect
    .element(
      screen.getByText("This server doesn't support Organize. Update it to organize its chats."),
    )
    .toBeVisible();
  await screen.getByRole("combobox", { name: "Server" }).click();
  await expect.element(page.getByRole("option", { name: environmentId })).toBeVisible();
});

it("says there is no chat to look at and offers no Start", async () => {
  setup({ board: { sweep: null, groups: [] }, preview: preview({ chatCount: 0 }) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect
    .element(screen.getByText("There are no chats in Chats from the last 30 days."))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start" })).not.toBeInTheDocument();
});

it("says there is nothing to review once the board is empty, and offers Start", async () => {
  setup({ board: reviewBoard([]) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(screen.getByText("Nothing to review right now.")).toBeVisible();
  await expect
    .element(screen.getByText("The last sweep found nothing to organize."))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Start" })).toBeVisible();
});

it("says how far a stopped sweep got, why, and to run it again", async () => {
  setup({
    board: reviewBoard(undefined, {
      state: "stopped",
      checked: 4,
      total: 12,
      skipped: "unavailable",
    }),
  });
  await using screen = await render(<OrganizePage environment={undefined} />);

  const notice = screen.getByRole("status").filter({ hasText: "before it stopped" });
  await expect.element(notice).toMatchTextContent("Jev looked at 4 of 12 chats before it stopped.");
  await expect.element(notice).toMatchTextContent("Jev couldn't be reached.");
  await expect.element(notice).toMatchTextContent("Run Organize again to look at the rest.");
});

it("says how many chats a sweep left out", async () => {
  setup({ board: reviewBoard(undefined, { leftOut: 30 }) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect
    .element(
      screen.getByText("Jev left out 30 older chats. It looks at 200 chats at most per sweep."),
    )
    .toBeVisible();
});

it("runs Organize again from review once the user confirms the proposals are replaced", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  await screen.getByRole("button", { name: "Run again" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect
    .element(dialog)
    .toMatchTextContent("replaces the open proposals and your edits to them");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(state.sweep).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Run again" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Run again" }).click();
  expect(state.sweep).toHaveBeenCalledExactlyOnceWith({ environmentId, input: {} });
});

it("disables every change a client without permission can't make", async () => {
  setup();
  state.allowedAtom = Atom.make(false);
  await using screen = await render(<OrganizePage environment={undefined} />);

  const beds = group(screen, "Garden beds");
  await expect.element(screen.getByRole("button", { name: "Run again" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Accept all" })).toBeDisabled();
  await expect.element(beds.getByRole("button", { name: "Accept" })).toBeDisabled();
  await expect.element(beds.getByRole("button", { name: "Drop" })).toBeDisabled();
  await expect.element(beds.getByRole("textbox", { name: "Project name" })).toBeDisabled();
  await expect.element(beds.getByRole("combobox", { name: "Parent project" })).toBeDisabled();
  await expect.element(beds.getByRole("button", { name: "Move Soil mix to…" })).toBeDisabled();
  expect(state.edit).not.toHaveBeenCalled();
});

it("disables Start and Undo for a client without permission", async () => {
  const done: OrganizeGroup = {
    ...beds,
    status: "accepted",
    acceptedProjectId: ProjectId.make("p-beds"),
    canUndo: true,
  };

  setup({ board: reviewBoard([done]) });
  state.allowedAtom = Atom.make(false);
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(screen.getByRole("button", { name: "Start" })).toBeDisabled();
  await expect
    .element(group(screen, "Garden beds").getByRole("button", { name: "Undo" }))
    .toBeDisabled();
});

it("starts a drag only from a chat's handle, so the row still scrolls on touch", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  const row = rowOf(group(screen, "Garden beds"), "Soil mix");
  await expect.element(row).toBeVisible();
  expect(getComputedStyle(row.element()).touchAction).not.toBe("none");

  expect(
    getComputedStyle(handleOf(group(screen, "Garden beds"), "Soil mix").element()).touchAction,
  ).toBe("none");

  const title = row.getByText("Soil mix").element();
  const end = centerOf(group(screen, "College / CO510").element());
  title.dispatchEvent(pointer("pointerdown", centerOf(title)));
  document.dispatchEvent(pointer("pointermove", end));
  document.dispatchEvent(pointer("pointerup", end));

  await expect.element(row).toBeVisible();
  expect(state.edit).not.toHaveBeenCalled();
});

it("keeps a name that is still being composed", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  const name = group(screen, "Garden beds").getByRole("textbox", { name: "Project name" });
  await name.fill("Raised");
  name
    .element()
    .dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );

  expect(state.edit).not.toHaveBeenCalled();
  await expect.element(name).toHaveFocus();
});

it("puts the stored name back and shows why when a rename fails", async () => {
  setup();
  state.edit.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("That group is no longer on the board."))),
  );
  await using screen = await render(<OrganizePage environment={undefined} />);

  const name = group(screen, "Garden beds").getByRole("textbox", { name: "Project name" });
  await name.fill("Raised beds");
  await userEvent.keyboard("{Enter}");

  await expect.element(screen.getByRole("alert")).toMatchTextContent("no longer on the board");
  await expect.element(name).toHaveValue("Garden beds");
});

it("moves focus to the group a chat was moved to", async () => {
  setup();
  state.edit.mockResolvedValue(AsyncResult.success({}));
  await using screen = await render(<OrganizePage environment={undefined} />);

  await screen.getByRole("button", { name: "Move Soil mix to…" }).click();
  await page.getByRole("menuitem", { name: "College / CO510" }).click();

  await expect.element(group(screen, "College / CO510")).toHaveFocus();
});

it("moves focus to an accepted group once it is done, and to its result after undo", async () => {
  setup();
  state.accept.mockResolvedValue(
    AsyncResult.success({ results: [{ groupId: beds.id, moved: 3, skipped: [] }] }),
  );
  state.undo.mockResolvedValue(AsyncResult.success({ returned: 3, skipped: [], notes: [] }));
  await using screen = await render(<OrganizePage environment={undefined} />);

  await group(screen, "Garden beds").getByRole("button", { name: "Accept" }).click();
  await vi.waitFor(() => expect(state.accept).toHaveBeenCalled());

  const done: OrganizeGroup = {
    ...beds,
    status: "accepted",
    acceptedProjectId: ProjectId.make("p-beds"),
    chats: beds.chats.map((entry) => ({ ...entry, state: "moved" as const })),
    canUndo: true,
  };

  setBoard(reviewBoard([co510, done]));
  const doneCard = group(screen, "Garden beds");
  await expect.element(doneCard.getByRole("button", { name: "Undo" })).toBeVisible();
  await expect.element(doneCard).toHaveFocus();

  await doneCard.getByRole("button", { name: "Undo" }).click();
  await vi.waitFor(() => expect(state.undo).toHaveBeenCalled());
  setBoard(reviewBoard([co510]));

  await expect
    .element(group(screen, "Garden beds"))
    .toMatchTextContent("Returned 3 chats to Chats.");
  await expect.element(group(screen, "Garden beds")).toHaveFocus();
});

it("has the result live region in place before a result arrives", async () => {
  setup();
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(group(screen, "College / CO510").getByRole("status")).toBeInTheDocument();
});

it("counts one chat in the singular while a sweep runs", async () => {
  setup({ board: reviewBoard([], { state: "running", finishedAt: null, checked: 0, total: 1 }) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(screen.getByText("Looked at 0 of 1 chat")).toBeVisible();
});

it("names a chat with an empty title Untitled chat", async () => {
  setup({ board: reviewBoard([newGroup("g-blank", "Blank", [chat("t-blank", "")])]) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(rowOf(group(screen, "Blank"), "Untitled chat")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Move Untitled chat to…" }))
    .toBeVisible();
});

it("tells groups with the same name apart in the Move to menu", async () => {
  setup({
    board: reviewBoard([
      co510,
      beds,
      newGroup("g-beds-2", "Garden beds", [chat("t-pots", "Pot sizes")]),
    ]),
  });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await screen.getByRole("button", { name: "Move Essay outline to…" }).click();

  await expect
    .element(page.getByRole("menuitem", { name: "Garden beds (with Soil mix)" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "Garden beds (with Pot sizes)" }))
    .toBeVisible();
});

it("shows an undo's note on a returned chat once the group has left the board", async () => {
  const folderGone = "Its folder was gone, so it went back to a new Chats folder.";

  const done: OrganizeGroup = {
    ...beds,
    status: "accepted",
    acceptedProjectId: ProjectId.make("p-beds"),
    chats: beds.chats.map((entry) => ({ ...entry, state: "moved" as const })),
    canUndo: true,
  };

  setup({ board: reviewBoard([done]) });
  state.undo.mockResolvedValue(
    AsyncResult.success({
      returned: 3,
      skipped: [],
      notes: [{ threadId: ThreadId.make("t-soil"), reason: folderGone }],
    }),
  );
  await using screen = await render(<OrganizePage environment={undefined} />);

  await group(screen, "Garden beds").getByRole("button", { name: "Undo" }).click();
  await vi.waitFor(() => expect(state.undo).toHaveBeenCalled());
  setBoard(reviewBoard([]));

  await expect
    .element(group(screen, "Garden beds"))
    .toMatchTextContent("Returned 3 chats to Chats.");
  await expect.element(group(screen, "Garden beds")).toMatchTextContent(`Soil mix: ${folderGone}`);
});

describe("a group whose accept was interrupted", () => {
  const bread = newGroup("g-bread", "Bread", [
    chat("t-rye", "Rye starter", { state: "moved" }),
    chat("t-crust", "Crust"),
  ]);

  it("says so, shows what moved and only lets the accept finish", async () => {
    setup({ board: reviewBoard([co510, beds, bread]) });
    await using screen = await render(<OrganizePage environment={undefined} />);

    const card = group(screen, "Bread");
    await expect
      .element(card)
      .toMatchTextContent("Organize was interrupted while moving these chats.");
    await expect.element(rowOf(card, "Rye starter")).toMatchTextContent("Moved");
    await expect
      .element(card.getByRole("button", { name: "Move Rye starter to…" }))
      .not.toBeInTheDocument();
    await expect.element(card.getByRole("button", { name: "Move Crust to…" })).toBeDisabled();
    await expect.element(card.getByRole("button", { name: "Drop" })).toBeDisabled();
    await expect.element(card.getByRole("textbox", { name: "Project name" })).toBeDisabled();
    await expect.element(card.getByRole("combobox", { name: "Parent project" })).toBeDisabled();

    await card.getByRole("button", { name: "Finish accepting" }).click();
    expect(state.accept).toHaveBeenCalledWith({ environmentId, input: { groupIds: ["g-bread"] } });
  });

  it("is not offered as a place to move a chat to", async () => {
    setup({ board: reviewBoard([co510, beds, bread]) });
    await using screen = await render(<OrganizePage environment={undefined} />);

    await screen.getByRole("button", { name: "Move Soil mix to…" }).click();
    await expect.element(page.getByRole("menuitem", { name: "College / CO510" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Bread" })).not.toBeInTheDocument();
  });

  it("takes no dragged chat in", async () => {
    setup({ board: reviewBoard([co510, beds, bread]) });
    await using screen = await render(<OrganizePage environment={undefined} />);

    const card = group(screen, "Bread");
    const college = group(screen, "College / CO510");
    const soil = handleOf(group(screen, "Garden beds"), "Soil mix").element();
    const start = centerOf(soil);
    soil.dispatchEvent(pointer("pointerdown", start));
    document.dispatchEvent(pointer("pointermove", { x: start.x + 12, y: start.y + 12 }));
    await expect.element(page.getByTestId("organize-drag-overlay")).toBeVisible();
    document.dispatchEvent(pointer("pointermove", centerOf(college.element())));
    await expect.element(college).toHaveAttribute("data-drop-over", "true");

    // Once the lit group goes dark, the board has seen the pointer over Bread.
    const into = centerOf(card.element());
    document.dispatchEvent(pointer("pointermove", into));
    await expect.element(college).not.toHaveAttribute("data-drop-over");
    expect(card.element().getAttribute("data-drop-over")).toBeNull();
    document.dispatchEvent(pointer("pointerup", into));
    await expect.element(page.getByTestId("organize-drag-overlay")).not.toBeInTheDocument();

    expect(state.edit).not.toHaveBeenCalled();
  });

  it("lets no chat be dragged out", async () => {
    setup({ board: reviewBoard([co510, beds, bread]) });
    await using screen = await render(<OrganizePage environment={undefined} />);

    const card = group(screen, "Bread");
    await expect.element(card).toBeVisible();

    for (const title of ["Rye starter", "Crust"]) {
      expect(getComputedStyle(handleOf(card, title).element()).cursor).not.toBe("grab");
    }

    expect(
      getComputedStyle(handleOf(group(screen, "Garden beds"), "Soil mix").element()).cursor,
    ).toBe("grab");
  });
});

it("says once how many chats a sweep left out", async () => {
  setup({ board: reviewBoard([], { leftOut: 30 }), preview: preview({ leftOut: 30 }) });
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect
    .element(
      screen.getByText("Jev left out 30 older chats. It looks at 200 chats at most per sweep."),
    )
    .toBeVisible();
  await expect.element(screen.getByText("30 older chats are left out.")).not.toBeInTheDocument();
});

it("says the board couldn't load instead of waiting forever", async () => {
  setup({ board: null });
  state.boardFailed = true;
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(screen.getByText("Couldn't load Organize from this server.")).toBeVisible();
});

it("says the preview couldn't load instead of waiting forever", async () => {
  setup({ board: { sweep: null, groups: [] } });
  state.previewAtom = Atom.make(
    AsyncResult.failure<OrganizePreview, Error>(Cause.fail(new Error("offline"))),
  );
  await using screen = await render(<OrganizePage environment={undefined} />);

  await expect.element(screen.getByText("Couldn't load Organize from this server.")).toBeVisible();
});
