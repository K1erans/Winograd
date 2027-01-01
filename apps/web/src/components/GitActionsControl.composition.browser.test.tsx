import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import type {
  ReviewDiffLineBreakdownInput,
  ReviewDiffLineBreakdownResult,
  ReviewDiffPreviewResult,
} from "@t3tools/contracts/review";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { GitActionsControl } from "./GitActionsControl";

const commit = vi.hoisted(() => ({
  // SAFETY: widens the initial undefined so tests can assign a status later.
  status: undefined as VcsStatusResult | undefined,
}));

// Review queries are tagged stand-ins, so the query mock can answer each one.
// SAFETY: each field starts empty and a test assigns a value of the declared type before reading it.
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
  revisionedQuery: <Query,>(query: Query) => query,
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (query: { review?: "preview" | "lineBreakdown" } | null) => {
    if (query?.review === "preview") return { data: review.preview };

    if (query?.review === "lineBreakdown") {
      return { data: review.lineBreakdown, isPending: false, error: null };
    }

    return {
      data: {
        ...commit.status,
        sources: [],
        versionControlSystems: [],
        sourceControlProviders: [["github", "GitHub"] as const, ["gitlab", "GitLab"] as const].map(
          ([kind, label]) => ({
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
          }),
        ),
      },
    };
  },
}));

vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ run: vi.fn() }),
  useSourceControlActionRunning: vi.fn(),
  useVcsInitAction: vi.fn(),
  useVcsPullAction: vi.fn(),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: vi.fn(),
  }),
}));

function setup() {
  commit.status = undefined;
  review.preview = null;
  review.lineBreakdown = null;
  review.lineBreakdownInputs = [];
}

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
  // Each label also holds its counts in words for screen readers.
  await expect.element(page.getByText("Comments (approx.)", { exact: false })).toBeVisible();
  await expect.element(page.getByText("Generated", { exact: false })).toBeVisible();
  await expect.element(page.getByText("+900")).toBeVisible();
  await expect
    .element(page.getByText("Some files were too large to read, so comments may be undercounted."))
    .toBeVisible();
  // Every render asks for one comparison, which the query family reads once.
  expect(new Set(review.lineBreakdownInputs.map((input) => JSON.stringify(input))).size).toBe(1);
  expect(review.lineBreakdownInputs[0]).toMatchObject({ cwd: "/repo" });
});
