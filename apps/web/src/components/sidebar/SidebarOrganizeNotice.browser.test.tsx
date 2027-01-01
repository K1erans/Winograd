import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrganizeGroupId,
  type OrganizeBoard,
  type OrganizeGroup,
} from "@t3tools/contracts/organize";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi, type Mock } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarOrganizeNotice } from "./SidebarOrganizeNotice";

interface NoticeState {
  environmentIds: Array<string>;
  boards: Map<string, OrganizeBoard | null>;
  edit: Mock;
  navigate: Mock;
  canEdit: Atom.Atom<boolean> | null;
}

const state = vi.hoisted((): NoticeState => ({
  environmentIds: [],
  boards: new Map(),
  edit: vi.fn(),
  navigate: vi.fn(),
  canEdit: null,
}));

vi.mock("../../state/organize", () => ({
  organizeEnvironment: { edit: { permissionAtom: () => state.canEdit } },
  useOrganizeBoard: (environmentId: string) => state.boards.get(environmentId) ?? null,
}));

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.edit }));

vi.mock("../../state/environments", () => ({
  useEnvironmentIdentities: () =>
    state.environmentIds.map((environmentId) => ({ environmentId, label: environmentId })),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

function group(id: string, chatCount: number, unseen = true): OrganizeGroup {
  return {
    id: OrganizeGroupId.make(id),
    target: { kind: "new", name: `Group ${id}`, parentProjectId: null },
    status: "proposed",
    acceptedProjectId: null,
    unseen,
    canUndo: false,
    chats: Array.from({ length: chatCount }, (_, index) => ({
      threadId: ThreadId.make(`${id}-chat-${index}`),
      title: `Chat ${index}`,
      state: "proposed" as const,
    })),
  };
}

function board(...groups: OrganizeGroup[]): OrganizeBoard {
  return { sweep: null, groups };
}

function setup(boards: Record<string, OrganizeBoard | null>) {
  state.environmentIds = Object.keys(boards);
  state.boards = new Map(Object.entries(boards));
  state.edit.mockReset();
  state.navigate.mockReset();
  state.canEdit = Atom.make(true);
}

describe("SidebarOrganizeNotice", () => {
  it("is hidden while the board is loading", async () => {
    setup({ local: null });
    await using screen = await render(<SidebarOrganizeNotice />);
    expect(screen.container.textContent).toBe("");
  });

  it("is hidden when no group is unseen", async () => {
    setup({ local: board(group("a", 3, false), group("b", 4, false)) });
    await using screen = await render(<SidebarOrganizeNotice />);
    expect(screen.container.textContent).toBe("");
  });

  it("counts the chats of one unseen group", async () => {
    setup({ local: board(group("a", 3), group("seen", 5, false)) });
    await using screen = await render(<SidebarOrganizeNotice />);

    await expect
      .element(
        screen
          .getByRole("group", { name: "Organize chats" })
          .getByText("3 chats could become a project"),
      )
      .toBeVisible();
  });

  it("counts the groups when more than one is unseen", async () => {
    setup({ local: board(group("a", 3), group("b", 4), group("seen", 5, false)) });
    await using screen = await render(<SidebarOrganizeNotice />);

    await expect
      .element(
        screen
          .getByRole("group", { name: "Organize chats" })
          .getByText("2 groups of chats could become projects"),
      )
      .toBeVisible();
  });

  it("opens the board from Review", async () => {
    setup({ local: board(group("a", 3)) });
    await using screen = await render(<SidebarOrganizeNotice />);
    await screen.getByRole("button", { name: "Review" }).click();

    expect(state.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/organize" });
    expect(state.edit).not.toHaveBeenCalled();
  });

  it("marks the groups seen from the dismiss button", async () => {
    setup({ local: board(group("a", 3)) });
    await using screen = await render(<SidebarOrganizeNotice />);
    await screen.getByRole("button", { name: "Dismiss notice" }).click();

    expect(state.edit).toHaveBeenCalledExactlyOnceWith({
      environmentId: local,
      input: { type: "markSeen" },
    });
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("offers no Dismiss to a client that may not edit Organize", async () => {
    setup({ local: board(group("a", 3)) });
    state.canEdit = Atom.make(false);
    await using screen = await render(<SidebarOrganizeNotice />);

    await expect.element(screen.getByText("3 chats could become a project")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Review" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Dismiss notice" }))
      .not.toBeInTheDocument();
  });

  it("names the environment on Review when there is more than one", async () => {
    setup({ local: board(), remote: board(group("a", 3)) });
    await using screen = await render(<SidebarOrganizeNotice />);
    await screen.getByRole("button", { name: "Review" }).click();

    expect(state.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/organize",
      search: { environment: remote },
    });
  });

  it("keeps each environment's notice apart", async () => {
    setup({ local: board(group("a", 3)), remote: board(group("b", 4)) });
    await using screen = await render(<SidebarOrganizeNotice />);

    const notices = screen.getByRole("group", { name: "Organize chats" });
    await expect.element(notices.first().getByText("3 chats could become a project")).toBeVisible();
    await expect.element(notices.last().getByText("4 chats could become a project")).toBeVisible();

    await screen.getByRole("button", { name: "Dismiss notice" }).last().click();
    expect(state.edit).toHaveBeenCalledExactlyOnceWith({
      environmentId: remote,
      input: { type: "markSeen" },
    });
  });
});
