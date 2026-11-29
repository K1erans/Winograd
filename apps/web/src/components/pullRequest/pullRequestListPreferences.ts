import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ProjectId,
  PullRequestInvolvement,
  PullRequestListFilters,
  PullRequestListState,
} from "@t3tools/contracts";
import { Predicate, type Types } from "effect";

export const PullRequestListSort = Schema.Literals([
  "ready",
  "blocked",
  "updated",
  "newest",
  "oldest",
  "largest",
  "smallest",
]);

export type PullRequestListSort = typeof PullRequestListSort.Type;

export interface PullRequestListPreferences {
  readonly involvement: PullRequestInvolvement;
  readonly state: PullRequestListState;
  readonly environmentId?: EnvironmentId;
  readonly projectId?: ProjectId;
  readonly host?: string | undefined;
  readonly q?: string | undefined;
  readonly draft?: "only" | "hide";
  readonly review?: NonNullable<PullRequestListFilters["review"]>;
  readonly checks?: NonNullable<PullRequestListFilters["checks"]>;
  readonly author?: string | undefined;
  readonly labels?: ReadonlyArray<string> | undefined;
  readonly sort?: PullRequestListSort;
}

export type PullRequestListPreferencePatch = {
  [Key in keyof PullRequestListPreferences]?: PullRequestListPreferences[Key] | undefined;
};

const DEFAULT_PULL_REQUEST_LIST_PREFERENCES = {
  involvement: "all",
  state: "open",
} as const satisfies PullRequestListPreferences;

const BoundedPreference = Schema.String.check(Schema.isMaxLength(200));

export const PullRequestListPreferencesSchema = Schema.Struct({
  involvement: PullRequestInvolvement,
  state: PullRequestListState,
  environmentId: Schema.optional(EnvironmentId),
  projectId: Schema.optional(ProjectId),
  host: Schema.optional(BoundedPreference),
  q: Schema.optional(BoundedPreference),
  draft: PullRequestListFilters.fields.draft,
  review: PullRequestListFilters.fields.review,
  checks: PullRequestListFilters.fields.checks,
  author: Schema.optional(BoundedPreference),
  labels: Schema.optional(Schema.Array(BoundedPreference).check(Schema.isMaxLength(10))),
  sort: Schema.optional(PullRequestListSort),
});

const decodePullRequestListPreferences = Schema.decodeUnknownOption(
  PullRequestListPreferencesSchema,
);

const PULL_REQUEST_LIST_PREFERENCES_STORAGE_KEY = "t3.pullRequests.preferences";

type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

function resolvePreferenceStorage(
  storage: PreferenceStorage | undefined,
): PreferenceStorage | undefined {
  return storage ?? (typeof window === "undefined" ? undefined : window.localStorage);
}

export function pullRequestListPreferences(
  search: PullRequestListPreferences | Schema.Schema.Type<typeof PullRequestListPreferencesSchema>,
): PullRequestListPreferences {
  const preferences: Types.Mutable<PullRequestListPreferences> = {
    involvement: search.involvement,
    state: search.state,
  };

  if (search.environmentId) preferences.environmentId = search.environmentId;

  if (search.projectId) preferences.projectId = search.projectId;

  if (search.host) preferences.host = search.host;

  if (search.q) preferences.q = search.q;

  if (search.draft) preferences.draft = search.draft;

  if (search.review) preferences.review = search.review;

  if (search.checks) preferences.checks = search.checks;

  if (search.author) preferences.author = search.author;

  if (search.labels && search.labels.length > 0) preferences.labels = search.labels;

  if (search.sort && search.sort !== "ready") preferences.sort = search.sort;

  return preferences;
}

export function readPullRequestListPreferences(
  storage?: PreferenceStorage,
): PullRequestListPreferences {
  try {
    const raw = resolvePreferenceStorage(storage)?.getItem(
      PULL_REQUEST_LIST_PREFERENCES_STORAGE_KEY,
    );

    if (!raw) return DEFAULT_PULL_REQUEST_LIST_PREFERENCES;
    const decoded = decodePullRequestListPreferences(JSON.parse(raw));

    return Predicate.isTagged(decoded, "Some")
      ? pullRequestListPreferences(decoded.value)
      : DEFAULT_PULL_REQUEST_LIST_PREFERENCES;
  } catch {
    return DEFAULT_PULL_REQUEST_LIST_PREFERENCES;
  }
}

export function writePullRequestListPreferences(
  preferences: PullRequestListPreferences,
  storage?: PreferenceStorage,
): void {
  try {
    resolvePreferenceStorage(storage)?.setItem(
      PULL_REQUEST_LIST_PREFERENCES_STORAGE_KEY,
      JSON.stringify(preferences),
    );
  } catch {}
}
