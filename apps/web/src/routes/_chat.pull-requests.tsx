import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  boundPullRequestFilterText,
  type PullRequestListSort,
} from "../components/pullRequest/pullRequestListPreferences";
import { SORT_OPTIONS } from "../components/pullRequest/pullRequestListOptions";
import { type PullRequestsSearch } from "../components/pullRequest/usePullRequestListView";
import { PullRequestsPage } from "../components/pullRequest/PullRequestsPage";
import { Predicate } from "effect";

const MAX_SEARCH_LABEL_CANDIDATES = 100;
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);

const decodeSearchString = Schema.decodeUnknownOption(Schema.String);

function searchString(value: Option.Option<string>, maxLength: number) {
  if (Option.isNone(value)) return undefined;
  const trimmed = value.value.trim();

  return trimmed ? trimmed.slice(0, maxLength) : undefined;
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

function pullRequestSearchLabels(
  raw: PullRequestsSearchInput["labels"],
): PullRequestsSearch["labels"] {
  const values = (Array.isArray(raw) ? raw : Predicate.isString(raw) ? [raw] : []).slice(
    0,
    MAX_SEARCH_LABEL_CANDIDATES,
  );

  const labels: Array<string> = [];
  const seen = new Set<string>();

  for (const rawValue of values) {
    if (!Predicate.isString(rawValue)) continue;
    const value = boundPullRequestFilterText(rawValue.trim());
    const key = value.toLowerCase();

    if (value.length === 0 || seen.has(key)) continue;
    labels.push(value);
    seen.add(key);

    if (labels.length === 10) break;
  }

  return labels.length === 0 ? undefined : labels;
}

function validatePullRequestsSearch(raw: PullRequestsSearchInput): PullRequestsSearch {
  // Include every optional key as explicit undefined when invalid so raw parent search values do
  // not survive the router's search merge.
  return {
    selectedUrl: searchString(decodeSearchString(raw.selectedUrl), 4096),
    involvement:
      raw.involvement === "reviewing" || raw.involvement === "authored" ? raw.involvement : "all",
    state:
      raw.state === "closed" || raw.state === "merged" || raw.state === "all" ? raw.state : "open",
    // SAFETY: the check matches raw.sort against SORT_OPTIONS, whose values are PullRequestListSort.
    sort: SORT_OPTIONS.some((option) => option.value === raw.sort)
      ? (raw.sort as PullRequestListSort)
      : undefined,
    repository: searchString(decodeSearchString(raw.repository), 200),
    number:
      Predicate.isNumber(raw.number) && Number.isInteger(raw.number) && raw.number > 0
        ? raw.number
        : undefined,
    projectId: Option.getOrUndefined(decodeProjectId(raw.projectId)),
    environmentId: Option.getOrUndefined(decodeEnvironmentId(raw.environmentId)),
    host: Predicate.isString(raw.host)
      ? boundPullRequestFilterText(raw.host.trim()) || undefined
      : undefined,
    selectedProjectId: Option.getOrUndefined(decodeProjectId(raw.selectedProjectId)),
    selectedHost: searchString(decodeSearchString(raw.selectedHost), 200),
    selectedEnvironmentId: Option.getOrUndefined(decodeEnvironmentId(raw.selectedEnvironmentId)),
    q:
      Predicate.isString(raw.q) && raw.q
        ? boundPullRequestFilterText(raw.q) || undefined
        : undefined,
    draft: raw.draft === "only" || raw.draft === "hide" ? raw.draft : undefined,
    review:
      raw.review === "approved" ||
      raw.review === "changes-requested" ||
      raw.review === "review-required" ||
      raw.review === "none"
        ? raw.review
        : undefined,
    checks: raw.checks === "passing" || raw.checks === "failing" ? raw.checks : undefined,
    author: Predicate.isString(raw.author)
      ? boundPullRequestFilterText(raw.author.trim()) || undefined
      : undefined,
    labels: pullRequestSearchLabels(raw.labels),
  };
}

export const Route = createFileRoute("/_chat/pull-requests")({
  validateSearch: validatePullRequestsSearch,
  component: PullRequestsPage,
});
