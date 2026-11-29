import { pullRequestFilterProjects } from "@t3tools/client-runtime/pull-request-project-filter";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  ISSUE_LIST_MAX_EXCLUDED_PROJECTS,
  type EnvironmentId,
  type IssueListInput,
  type ProjectId,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import type { IssueListTarget } from "@t3tools/client-runtime/state/issues";

import type { IssuesSearch } from "./IssuesPage";
import { flow, Option, Schema } from "effect";

// The router reads a bare `key=42` as a number.
const decodeSearchText = Schema.decodeUnknownOption(Schema.Union([Schema.String, Schema.Number]));
const decodeSearchList = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

const boundedText = (value: string | number): string | undefined => {
  const trimmed = String(value).trim();

  return trimmed ? trimmed.slice(0, splitsSurrogatePair(trimmed, 200) ? 199 : 200) : undefined;
};

const bounded = flow(
  decodeSearchText,
  Option.match({ onNone: () => undefined, onSome: boundedText }),
);

const labelNames = (names: ReadonlyArray<string>): ReadonlyArray<string> | undefined =>
  names.length === 0 ? undefined : names.slice(0, 20);

const projectPair = flow(
  decodeSearchList,
  Option.match({
    onNone: () => [],
    onSome: (pair) => {
      const environmentId = bounded(pair[0]);
      const projectId = bounded(pair[1]);

      // SAFETY: URL ids are opaque keys; a stale or unknown pair only fails to match a project.
      return environmentId && projectId
        ? [[environmentId as EnvironmentId, projectId as ProjectId] as const]
        : [];
    },
  }),
);

const projectPairs = (
  pairs: ReadonlyArray<readonly [EnvironmentId, ProjectId]>,
): IssuesSearch["hideProjects"] =>
  pairs.length === 0 ? undefined : pairs.slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS);

interface UrlSearch {
  readonly who?: unknown;
  readonly status?: unknown;
  readonly hideProjects?: unknown;
  readonly host?: unknown;
  readonly q?: unknown;
  readonly label?: unknown;
  readonly assignee?: unknown;
  readonly order?: unknown;
  readonly selectedEnvironmentId?: unknown;
  readonly selectedProjectId?: unknown;
  readonly selectedHost?: unknown;
  readonly tracker?: unknown;
  readonly scope?: unknown;
  readonly key?: unknown;
}

// Every optional key is an own key, even when undefined: the router lays these over the parent
// route's unvalidated search, where a key left out would keep its raw value.
export const issuesSearchFromUrl = (raw: UrlSearch): IssuesSearch => ({
  who:
    raw.who === "assigned" || raw.who === "authored" || raw.who === "mentioned" ? raw.who : "all",
  status: raw.status === "closed" || raw.status === "all" ? raw.status : "open",
  hideProjects: projectPairs(
    Option.getOrElse(decodeSearchList(raw.hideProjects), () => []).flatMap(projectPair),
  ),
  host: bounded(raw.host),
  q: bounded(raw.q),
  label: labelNames(
    Option.getOrElse(decodeSearchList(raw.label), () => [raw.label]).flatMap(
      (name) => bounded(name) ?? [],
    ),
  ),
  assignee: bounded(raw.assignee),
  order: raw.order === "created" ? "created" : undefined,
  // SAFETY: URL ids are opaque keys; an unknown id only fails to select a row.
  selectedEnvironmentId: bounded(raw.selectedEnvironmentId) as EnvironmentId | undefined,
  // SAFETY: URL ids are opaque keys; an unknown id only fails to select a row.
  selectedProjectId: bounded(raw.selectedProjectId) as ProjectId | undefined,
  selectedHost: bounded(raw.selectedHost),
  tracker: bounded(raw.tracker),
  scope: bounded(raw.scope),
  key: bounded(raw.key),
});

/**
 * One choice per project: projects on one repository can read different Linear teams. Scratch
 * projects stay, since Settings can bind one to a Linear team.
 */
export const issueFilterProjects = (
  projects: ReadonlyArray<EnvironmentProject>,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
) =>
  pullRequestFilterProjects(
    projects.map((project) => ({ ...project, repositoryIdentity: null })),
    environmentLabels,
  );

/** The same key as `pullRequestProjectKey`. */
const projectKey = (project: { readonly id: ProjectId; readonly environmentId: EnvironmentId }) =>
  JSON.stringify([project.environmentId, project.id]);

export const issueProjectKeys = (pairs: IssuesSearch["hideProjects"]): ReadonlySet<string> =>
  new Set((pairs ?? []).map((pair) => JSON.stringify(pair)));

/**
 * Each environment leaves out its hidden projects, named from the saved pairs so a listing sent
 * before the project list loads still leaves them out. One with every project hidden is not read.
 * Rows past the request limit are hidden on the client.
 */
export function issueListTargets(
  environmentIds: ReadonlyArray<EnvironmentId>,
  projects: ReadonlyArray<{ readonly id: ProjectId; readonly environmentId: EnvironmentId }>,
  hidden: IssuesSearch["hideProjects"],
  input: IssueListInput,
): ReadonlyArray<IssueListTarget> {
  const keys = issueProjectKeys(hidden);

  return environmentIds.flatMap((environmentId) => {
    const own = projects.filter((project) => project.environmentId === environmentId);

    if (own.length > 0 && own.every((project) => keys.has(projectKey(project)))) return [];

    const excludeProjectIds = (
      own.length > 0
        ? own.flatMap((project) => (keys.has(projectKey(project)) ? [project.id] : []))
        : (hidden ?? [])
            .filter(([environment]) => environment === environmentId)
            .map(([, projectId]) => projectId)
    ).slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS);

    return [
      {
        environmentId,
        input: excludeProjectIds.length ? { ...input, excludeProjectIds } : input,
      },
    ];
  });
}
