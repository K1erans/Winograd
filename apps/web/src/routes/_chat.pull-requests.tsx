import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { createFileRoute } from "@tanstack/react-router";

import { type PullRequestListSort } from "../components/pullRequest/pullRequestListPreferences";
import { SORT_OPTIONS } from "../components/pullRequest/pullRequestListOptions";
import { type PullRequestsSearch } from "../components/pullRequest/usePullRequestListView";
import { PullRequestsPage } from "../components/pullRequest/PullRequestsPage";
import { Predicate, type Types } from "effect";

const MAX_SEARCH_LABEL_CANDIDATES = 100;

function sliceSearchText(value: string) {
  return value.slice(0, splitsSurrogatePair(value, 200) ? 199 : 200);
}

/** The address values this route reads, still unparsed. */
interface PullRequestsSearchInput {
  readonly selectedUrl?: unknown;
  readonly involvement?: unknown;
  readonly state?: unknown;
  readonly sort?: unknown;
  readonly repository?: unknown;
  readonly number?: unknown;
  readonly projectId?: unknown;
  readonly environmentId?: unknown;
  readonly host?: unknown;
  readonly selectedProjectId?: unknown;
  readonly selectedHost?: unknown;
  readonly selectedEnvironmentId?: unknown;
  readonly q?: unknown;
  readonly draft?: unknown;
  readonly review?: unknown;
  readonly checks?: unknown;
  readonly author?: unknown;
  readonly labels?: unknown;
}

function pullRequestSearchLabels(raw: PullRequestsSearchInput["labels"]): PullRequestsSearch["labels"] {
  const values = (Array.isArray(raw) ? raw : Predicate.isString(raw) ? [raw] : []).slice(
    0,
    MAX_SEARCH_LABEL_CANDIDATES,
  );

  const labels: Array<string> = [];
  const seen = new Set<string>();

  for (const rawValue of values) {
    if (!Predicate.isString(rawValue)) continue;
    const value = sliceSearchText(rawValue.trim());
    const key = value.toLowerCase();

    if (value.length === 0 || seen.has(key)) continue;
    labels.push(value);
    seen.add(key);

    if (labels.length === 10) break;
  }

  return labels.length === 0 ? undefined : labels;
}

function validatePullRequestsSearch(raw: PullRequestsSearchInput): PullRequestsSearch {
  const involvement =
    raw.involvement === "reviewing" || raw.involvement === "authored" ? raw.involvement : "all";

  const state =
    raw.state === "closed" || raw.state === "merged" || raw.state === "all" ? raw.state : "open";

  const search: Types.Mutable<PullRequestsSearch> = Predicate.isString(raw.selectedUrl)
    ? { selectedUrl: raw.selectedUrl.slice(0, 4096), involvement, state }
    : { involvement, state };

  if (SORT_OPTIONS.some((option) => option.value === raw.sort)) {
    // SAFETY: the check above matched raw.sort against SORT_OPTIONS, whose values are PullRequestListSort.
    search.sort = raw.sort as PullRequestListSort;
  }

  if (Predicate.isString(raw.repository) && raw.repository) {
    search.repository = raw.repository.slice(0, 200);
  }

  if (Predicate.isNumber(raw.number) && Number.isInteger(raw.number) && raw.number > 0) {
    search.number = raw.number;
  }

  if (Predicate.isString(raw.projectId) && raw.projectId) {
    // SAFETY: route ids are opaque strings; the page treats an unknown id as unmatched.
    search.projectId = raw.projectId as ProjectId;
  }

  if (Predicate.isString(raw.environmentId) && raw.environmentId) {
    // SAFETY: route ids are opaque strings; the page treats an unknown id as unmatched.
    search.environmentId = raw.environmentId as EnvironmentId;
  }

  if (Predicate.isString(raw.host) && raw.host) search.host = raw.host.slice(0, 200);

  if (Predicate.isString(raw.selectedProjectId) && raw.selectedProjectId) {
    // SAFETY: route ids are opaque strings; the page treats an unknown id as unmatched.
    search.selectedProjectId = raw.selectedProjectId as ProjectId;
  }

  if (Predicate.isString(raw.selectedHost) && raw.selectedHost) {
    search.selectedHost = raw.selectedHost.slice(0, 200);
  }

  if (Predicate.isString(raw.selectedEnvironmentId) && raw.selectedEnvironmentId) {
    // SAFETY: route ids are opaque strings; the page treats an unknown id as unmatched.
    search.selectedEnvironmentId = raw.selectedEnvironmentId as EnvironmentId;
  }

  // Always include free-text keys to override numeric values in the parent route's unvalidated search.
  search.q = Predicate.isString(raw.q) && raw.q ? sliceSearchText(raw.q) : undefined;

  if (raw.draft === "only" || raw.draft === "hide") search.draft = raw.draft;

  if (
    raw.review === "approved" ||
    raw.review === "changes-requested" ||
    raw.review === "review-required" ||
    raw.review === "none"
  ) {
    search.review = raw.review;
  }

  if (raw.checks === "passing" || raw.checks === "failing") search.checks = raw.checks;

  search.author = Predicate.isString(raw.author)
    ? sliceSearchText(raw.author.trim()) || undefined
    : undefined;

  search.labels = pullRequestSearchLabels(raw.labels);

  return search;
}

export const Route = createFileRoute("/_chat/pull-requests")({
  validateSearch: validatePullRequestsSearch,
  component: PullRequestsPage,
});
