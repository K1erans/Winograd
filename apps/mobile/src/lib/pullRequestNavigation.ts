import { parsePullRequestAnchor } from "@t3tools/shared/pullRequestAnchor";
import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, type IssueRef } from "@t3tools/contracts";

interface NativePullRequestDestination {
  environmentId: string;
  projectId: string;
  repository: string;
  number: number;
  navigationUrl?: string;
  host?: string;
}

/** The PullRequest route for a change request link from a project, or null for the browser. */
export function nativePullRequestDestination(
  url: string,
  context: { environmentId: string; projectId: string } | null,
  projects: ReadonlyArray<Pick<EnvironmentProject, "id" | "environmentId" | "repositoryIdentity">>,
  configLoaded: (environmentId: EnvironmentId) => boolean,
) {
  if (!context) return null;

  const target = resolveChangeRequestLinkTarget({
    url,
    projects,
    configLoaded,
    environmentId: EnvironmentId.make(context.environmentId),
    projectId: ProjectId.make(context.projectId),
    lendHostProject: true,
  });

  if (target === null) return null;

  const destination: NativePullRequestDestination = {
    environmentId: context.environmentId,
    projectId: String(target.project.id),
    repository: target.repository,
    number: target.number,
  };

  if (parsePullRequestAnchor(url)) destination.navigationUrl = url;

  if (target.host !== undefined) destination.host = target.host;

  return destination;
}

/**
 * The pull request an issue link may name instead, on a host that numbers both in one sequence
 * and writes every `#12` through its issue route. Null elsewhere. Only a candidate to read.
 */
export function pullRequestCandidateForIssueLink(
  url: string,
  ref: Pick<IssueRef, "projectId" | "host" | "scope" | "key">,
) {
  const candidateUrl = sourceControlClients.changeRequestUrlFromReferenceAutolink(url);
  const number = Number(ref.key);

  if (candidateUrl === null || !Number.isInteger(number) || number <= 0) return null;

  return {
    target:
      ref.host === undefined
        ? { projectId: ref.projectId, repository: ref.scope, number }
        : { projectId: ref.projectId, host: ref.host, repository: ref.scope, number },
    navigationUrl: parsePullRequestAnchor(candidateUrl) ? candidateUrl : undefined,
  };
}
