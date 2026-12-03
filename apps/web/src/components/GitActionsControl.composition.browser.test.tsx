import {
  EnvironmentId,
  SourceControlProviderKind,
  ThreadId,
  type ReviewDiffLineBreakdownInput,
  type ReviewDiffLineBreakdownResult,
  type ReviewDiffPreviewResult,
  type VcsStatusResult,
} from "@t3tools/contracts";
import type { RunVcsStackedActionInput } from "@t3tools/client-runtime/state/vcs";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { GitActionsControl, PublishRepositoryDialog } from "./GitActionsControl";

const publish = vi.hoisted(() => ({ run: vi.fn() }));

const commit = vi.hoisted(() => ({
  // SAFETY: widens the initial undefined so tests can assign a status later.
  status: undefined as VcsStatusResult | undefined,
  run: vi.fn(),
}));
// Review queries are tagged stand-ins, so the query mock can answer each one.
const review = vi.hoisted(() => ({
  preview: null as ReviewDiffPreviewResult | null,
  lineBreakdown: null as ReviewDiffLineBreakdownResult | null,
  lineBreakdownInputs: [] as Array<ReviewDiffLineBreakdownInput>,
}));

vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: () => ({ review: "preview" }),
    diffLineBreakdown: ({ input }: { input: ReviewDiffLineBreakdownInput }) => {
      review.lineBreakdownInputs.push(input);
      return { review: "lineBreakdown" };
    },
  },
}));

vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true }),
}));

vi.mock("@t3tools/client-runtime/state/revisionedQuery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/revisionedQuery")>()),
  revisionedQuery: (query: unknown) => query,
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (query: { review?: "preview" | "lineBreakdown" } | null) =>
    query?.review === "preview"
      ? { data: review.preview }
      : query?.review === "lineBreakdown"
        ? { data: review.lineBreakdown, isPending: false, error: null }
        : {
            data: {
              ...commit.status,
              sources: [],
              versionControlSystems: [],
              sourceControlProviders: [
                ["github", "GitHub"] as const,
                ["gitlab", "GitLab"] as const,
              ].map(([kind, label]) => ({
                kind: SourceControlProviderKind.make(kind),
                label,
                status: "available",
                version: Option.none(),
                installHint: `Install ${label}`,
                detail: Option.none(),
                auth: {
                  status: "authenticated",
                  account: Option.none(),
                  host: Option.none(),
                  detail: Option.none(),
                },
              })),
            },
          },
}));

vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ run: commit.run }),
  useSourceControlActionRunning: vi.fn(),
  useVcsInitAction: vi.fn(),
  useVcsPullAction: vi.fn(),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: publish.run,
  }),
}));

function setup() {
  commit.status = undefined;
  review.preview = null;
  review.lineBreakdown = null;
  review.lineBreakdownInputs = [];
  publish.run.mockReset();
  publish.run.mockReturnValue(new Promise(() => {}));
}

it("keeps composition Enter in the repository path from publishing", async () => {
  setup();

  await using _screen = await render(
    <PublishRepositoryDialog
      open
      onOpenChange={() => {}}
      environmentId={null}
      threadRef={null}
      gitCwd="/repo"
      offeredProviders={undefined}
    />,
  );

  await page.getByRole("button", { name: "Next" }).click();
  const path = page.getByRole("textbox", { name: "Repository" });
  await path.fill("octo/repo");

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      ...nativeEvent,
      bubbles: true,
      cancelable: true,
    });

    await act(() => path.element().dispatchEvent(event));
    expect(publish.run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  }

  await userEvent.keyboard("{Enter}");
  expect(publish.run).toHaveBeenCalledOnce();
});

it("keeps edits to a retry selection when branch status arrives after the failure", async () => {
  const status: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: ["include.txt", "later.txt", "also-later.txt"].map((path) => ({
        path,
        insertions: 1,
        deletions: 0,
      })),
      insertions: 3,
      deletions: 0,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };

  commit.status = status;
  commit.run.mockReset();
  commit.run.mockImplementation(async ({ actionId, onProgress }: RunVcsStackedActionInput) => {
    onProgress?.({
      actionId,
      cwd: "/repo",
      action: "commit",
      kind: "action_failed",
      phase: "commit",
      message: "Commit rejected",
      createdBranch: "feature/retry",
    });

    return AsyncResult.failure(Cause.fail(new Error("Commit rejected")));
  });

  const ui = () => (
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />
  );

  await using screen = await render(ui());

  const openCommit = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
  };

  await openCommit();
  await page.getByRole("checkbox", { name: "Include later.txt", exact: true }).click();
  await act(() => {
    page
      .getByRole("button", { name: "Commit on new branch", exact: true })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(commit.run).toHaveBeenCalledOnce();

  await openCommit();
  await page.getByRole("checkbox", { name: "Include also-later.txt" }).click();
  commit.status = { ...status, refName: "feature/retry", isDefaultRef: false };
  await screen.rerender(ui());

  await expect
    .element(page.getByRole("checkbox", { name: "Include later.txt", exact: true }))
    .not.toBeChecked();
  await expect
    .element(page.getByRole("checkbox", { name: "Include also-later.txt" }))
    .not.toBeChecked();
});

it("draws the Changes split as a bar and counts comments only once it is expanded", async () => {
  setup();
  commit.status = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: "feature/split",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    branchChanges: { baseRef: "main", insertions: 910, deletions: 2 },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  review.preview = {
    cwd: "/repo",
    generatedAt: DateTime.makeUnsafe(0),
    sources: [
      {
        id: "branch-range",
        kind: "branch-range",
        title: "Changes vs main",
        baseRef: "main",
        headRef: "feature/split",
        diff: "",
        diffHash: "hash",
        truncated: false,
        files: [
          { path: "src/app.ts", previousPath: null, additions: 10, deletions: 2 },
          // A path that reads as code, which .gitattributes marks generated.
          {
            path: "src/schema.ts",
            previousPath: null,
            additions: 900,
            deletions: 0,
            generated: true,
          },
        ],
      },
    ],
  };
  review.lineBreakdown = {
    kinds: null,
    comments: { additions: 4, deletions: 1 },
    partial: true,
  };
  await using _screen = await render(
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showActions={false}
    />,
  );

  const bar = page.getByRole("button", { name: "Show line breakdown" });
  await expect.element(bar).toBeVisible();
  const segments = [...bar.element().querySelectorAll<HTMLElement>("[data-kind]")];
  expect(segments.map((segment) => segment.dataset.kind)).toEqual(["code", "generated"]);
  expect(segments.map((segment) => Number.parseFloat(segment.style.width).toFixed(1))).toEqual([
    "1.3",
    "98.7",
  ]);
  expect(review.lineBreakdownInputs).toEqual([]);

  await bar.click();
  await expect.element(page.getByText("Comments (approx.)")).toBeVisible();
  await expect.element(page.getByText("Generated")).toBeVisible();
  await expect.element(page.getByText("+900")).toBeVisible();
  await expect
    .element(page.getByText("Some files were too large to read, so comments may be undercounted."))
    .toBeVisible();
  // Every render asks for one comparison, which the query family reads once.
  expect(new Set(review.lineBreakdownInputs.map((input) => JSON.stringify(input))).size).toBe(1);
  expect(review.lineBreakdownInputs[0]).toMatchObject({ cwd: "/repo" });
});
