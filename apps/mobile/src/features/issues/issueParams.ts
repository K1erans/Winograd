import type { NavigationState } from "@react-navigation/native";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListEntry,
  type IssueRef,
} from "@t3tools/contracts";
import { Predicate } from "effect";

/** Route params that name one issue. Plain strings, so a link can carry them. */
export type IssueParams = {
  readonly environmentId: string;
  readonly projectId: string;
  readonly tracker: string;
  readonly host?: string;
  readonly scope: string;
  readonly issueKey: string;
  /** The list row the issue was opened from, shown until its detail arrives. */
  readonly initialSummary?: IssueListEntry;
};

export function issueTarget(params: IssueParams) {
  const input: IssueRef = params.host
    ? {
        projectId: ProjectId.make(params.projectId),
        tracker: IssueTrackerKind.make(params.tracker),
        host: params.host,
        scope: params.scope,
        key: params.issueKey,
      }
    : {
        projectId: ProjectId.make(params.projectId),
        tracker: IssueTrackerKind.make(params.tracker),
        scope: params.scope,
        key: params.issueKey,
      };

  return { environmentId: EnvironmentId.make(params.environmentId), input };
}

/** The params without the list row, for the screens an issue opens. */
export function issueIdentity({ initialSummary: _, ...identity }: IssueParams) {
  return identity;
}

/** The identity the Issues tab remembers and the list marks as selected. */
export function issueParamsKey(
  params: Pick<IssueParams, "environmentId" | "projectId" | "host" | "scope" | "issueKey">,
) {
  return [
    params.environmentId,
    params.projectId,
    (params.host ?? "").toLowerCase(),
    params.scope.toLowerCase(),
    params.issueKey,
  ].join("\u0000");
}

/** Whether a list row is the selected issue. A key without a host names the issue on its public host. */
export function isSelectedIssueRow(
  selectedKey: string | null | undefined,
  row: Readonly<Record<"environmentId" | "projectId" | "host" | "scope" | "key", string>>,
) {
  return [row.host, ""].some(
    (host) => selectedKey === issueParamsKey({ ...row, issueKey: row.key, host }),
  );
}

/** Route params that may name an issue; any of them can be missing or another route's value. */
interface IssueRouteParamsCandidate {
  readonly environmentId?: unknown;
  readonly projectId?: unknown;
  readonly scope?: unknown;
  readonly issueKey?: unknown;
  readonly host?: unknown;
}

/** The selected issue's key from a route's params, when they name one. */
export function selectedIssueKeyOf(params: IssueRouteParamsCandidate | undefined) {
  const value = params;

  return Predicate.isString(value?.environmentId) &&
    Predicate.isString(value.projectId) &&
    Predicate.isString(value.scope) &&
    Predicate.isString(value.issueKey)
    ? issueParamsKey(
        Predicate.isString(value.host)
          ? {
              environmentId: value.environmentId,
              projectId: value.projectId,
              scope: value.scope,
              issueKey: value.issueKey,
              host: value.host,
            }
          : {
              environmentId: value.environmentId,
              projectId: value.projectId,
              scope: value.scope,
              issueKey: value.issueKey,
            },
      )
    : null;
}

/** The issue the detail pane shows, for marking its row in the Android sidebar. */
export function selectedIssueKey(state: Pick<NavigationState, "routes" | "index">) {
  for (let index = state.index; index >= 0; index--) {
    const route = state.routes[index];

    if (!route) continue;

    if (route.name === "Home" || !route.name.startsWith("Issue")) return null;
    const key = selectedIssueKeyOf(route.params);

    if (key !== null || route.name === "Issue") return key;
  }

  return null;
}
