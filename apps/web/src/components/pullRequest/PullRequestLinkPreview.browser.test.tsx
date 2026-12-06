import { EnvironmentId, ProjectId, type PullRequestSummary } from "@t3tools/contracts";
import { Predicate } from "effect";
import type { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const known = vi.hoisted(
  () =>
    // SAFETY: a complete summary fixture; hoisted code cannot reach the id constructors, so ids are plain strings.
    ({
      provider: "github",
      projectId: "project",
      repository: "owner/repo",
      number: 1,
      title: "Known title",
      url: "https://github.com/owner/repo/pull/1",
      state: "open",
      headBranch: "feature",
      baseBranch: "main",
      updatedAt: "2026-09-01T00:00:00Z",
    }) as PullRequestSummary,
);

// Each test sets the partial fixture the preview and activity reads return.
interface ReadFixtures {
  restoredPreview: unknown;
  activity: unknown;
}

const state: ReadFixtures = vi.hoisted(() => ({ restoredPreview: null, activity: null }));

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  // The host has not answered the preview read yet.
  // SAFETY: the preview only reads these fields of the query view.
  useEnvironmentQuery: (<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null) => ({
    data:
      atom === null
        ? null
        : Predicate.hasProperty(atom, "activity")
          ? state.activity
          : state.restoredPreview,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: atom !== null,
    isSuccess: false,
    refresh: () => undefined,
  })) as never,
}));

vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    // SAFETY: the preview only reads the shared summary this hook returns.
    useSharedPullRequestSummary: (() => known) as never,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      // SAFETY: a stand-in atom the mocked query recognizes by its `activity` key.
      activity: ((target: Parameters<typeof actual.pullRequestEnvironment.activity>[0]) => ({
        activity: target,
      })) as never,
    },
  };
});

import { render } from "../../../test/render";
import { PullRequestLinkPreview } from "./PullRequestLinkPreview";

function setup(next: Partial<typeof state> = {}) {
  Object.assign(state, { restoredPreview: null, activity: null }, next);
}

function renderPreview() {
  return render(
    <PullRequestLinkPreview
      link={<a href={known.url}>#1</a>}
      originalUrl={known.url}
      target={{
        environmentId: EnvironmentId.make("environment"),
        input: { projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 },
      }}
    />,
  );
}

it("keeps a refreshing preview's state and title over an older known summary", async () => {
  setup({
    restoredPreview: {
      projectId: "project",
      repository: "owner/repo",
      number: 1,
      title: "Renamed title",
      url: known.url,
      author: { login: "octocat" },
      state: "closed",
      isDraft: false,
      createdAt: "2026-08-01T00:00:00Z",
    },
  });
  await using screen = await renderPreview();

  await userEvent.hover(screen.getByRole("link"));

  await expect.element(page.getByText("Renamed title")).toBeVisible();
  await expect.element(page.getByText("Closed", { exact: true })).toBeVisible();
  expect(page.getByText("Known title").query()).toBeNull();
});
