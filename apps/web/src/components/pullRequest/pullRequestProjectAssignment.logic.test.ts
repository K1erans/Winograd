import {
  SourceControlProviderKind,
  EnvironmentId,
  ProjectId,
  type PullRequestProviderSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  assignProjectsToEnvironments,
  rememberPullRequestHosts,
  resolvePickableEnvironments,
  type AssignableProject,
} from "./pullRequestProjectAssignment.logic";

const project = (
  id: string,
  environmentId: string,
  canonicalKey?: string,
): AssignableProject & { workspaceRoot: string } => ({
  id: ProjectId.make(id),
  environmentId: EnvironmentId.make(environmentId),
  repositoryIdentity: canonicalKey === undefined ? null : { canonicalKey },
  workspaceRoot: `/srv/${environmentId}/${id}`,
});

const envs = (...ids: ReadonlyArray<string>) => ids.map((id) => EnvironmentId.make(id));

const plain = (assignment: Map<EnvironmentId, ProjectId[]>) =>
  Object.fromEntries([...assignment].map(([id, projectIds]) => [id, projectIds]));

const hostAvailability = (hosts: ReadonlyMap<string, boolean>) => ({
  hosts: new Map([...hosts].map(([host, configured]) => [host, { configured, observedAt: 0 }])),
  projectHosts: new Map<ProjectId, { host: string; observedAt: number }>(),
});

const provider = (host: string, configured: boolean): PullRequestProviderSummary => ({
  host,
  kind: SourceControlProviderKind.make("bitbucket"),
  searchesOnHost: false,
  projectCount: 1,
  configured,
  detail: configured ? null : "Credentials rejected",
});

describe("host read results", () => {
  const environmentId = EnvironmentId.make("env-1");

  it("remembers a failed host after the assignment stops requesting it", () => {
    const failed = rememberPullRequestHosts(new Map(), [
      [environmentId, { providers: [provider("BITBUCKET.org", false)] }, 100],
    ]);

    const next = rememberPullRequestHosts(failed, [
      [environmentId, { providers: [provider("github.com", true)] }, 200],
    ]);

    expect(
      [...next.get(environmentId)!.hosts].map(([host, read]) => [host, read.configured]),
    ).toEqual([
      ["bitbucket.org", false],
      ["github.com", true],
    ]);
    expect(
      [...failed.get(environmentId)!.hosts].map(([host, read]) => [host, read.configured]),
    ).toEqual([["bitbucket.org", false]]);
  });
});

describe("one server per repository", () => {
  it("lets the first server list a repository both hold", () => {
    const assignment = assignProjectsToEnvironments(
      [
        project("a1", "env-1", "github.com/acme/app"),
        project("b1", "env-1", "github.com/acme/tools"),
        project("a2", "env-2", "github.com/acme/app"),
        project("c2", "env-2", "github.com/acme/site"),
      ],
      envs("env-1", "env-2"),
      EnvironmentId.make("env-1"),
    );

    expect(plain(assignment)).toEqual({ "env-1": ["a1", "b1"], "env-2": ["c2"] });
  });

  it("prefers the named server over the first one", () => {
    const assignment = assignProjectsToEnvironments(
      [
        project("a1", "env-1", "github.com/acme/app"),
        project("a2", "env-2", "github.com/acme/app"),
      ],
      envs("env-1", "env-2"),
      EnvironmentId.make("env-2"),
    );

    expect(plain(assignment)).toEqual({ "env-2": ["a2"] });
  });

  it("lets a reachable server list a repository an unreachable one also holds", () => {
    const assignment = assignProjectsToEnvironments(
      [
        project("a1", "env-1", "github.com/acme/app"),
        project("b1", "env-1", "github.com/acme/tools"),
        project("a2", "env-2", "github.com/acme/app"),
      ],
      envs("env-1", "env-2"),
      EnvironmentId.make("env-1"),
      undefined,
      new Set(envs("env-1")),
    );

    expect(plain(assignment)).toEqual({ "env-1": ["b1"], "env-2": ["a2"] });

    const unreadableHost = assignProjectsToEnvironments(
      [
        project("a1", "env-1", "github.com/acme/app"),
        project("a2", "env-2", "github.com/acme/app"),
      ],
      envs("env-1", "env-2"),
      EnvironmentId.make("env-1"),
      new Map([[EnvironmentId.make("env-2"), hostAvailability(new Map([["github.com", false]]))]]),
      new Set(envs("env-1")),
    );

    expect(plain(unreadableHost)).toEqual({ "env-2": ["a2"] });
  });

  it("falls back from an unreadable host without moving other repositories", () => {
    const assignment = assignProjectsToEnvironments(
      [
        project("a1", "env-1", "bitbucket.org/acme/app"),
        project("b1", "env-1", "github.com/acme/tools"),
        project("a2", "env-2", "bitbucket.org/acme/app"),
        project("b2", "env-2", "github.com/acme/tools"),
      ],
      envs("env-1", "env-2"),
      EnvironmentId.make("env-1"),
      new Map([
        [EnvironmentId.make("env-1"), hostAvailability(new Map([["bitbucket.org", false]]))],
      ]),
    );

    expect(plain(assignment)).toEqual({ "env-1": ["b1"], "env-2": ["a2"] });
  });

  it("keeps a server's own worktrees of the repository it lists", () => {
    const assignment = assignProjectsToEnvironments(
      [
        project("a1", "env-1", "github.com/acme/app"),
        project("a1-wt", "env-1", "GitHub.com/acme/app"),
        project("a2", "env-2", "github.com/acme/app"),
      ],
      envs("env-1", "env-2"),
      EnvironmentId.make("env-1"),
    );

    expect(plain(assignment)).toEqual({ "env-1": ["a1", "a1-wt"] });
  });
});

const connected = (...ids: ReadonlyArray<string>) =>
  ids.map((id) => ({ environmentId: EnvironmentId.make(id), label: `Server ${id}` }));

const on = (environmentId: string, projectId: string) => ({
  environmentId: EnvironmentId.make(environmentId),
  projectId: ProjectId.make(projectId),
});

describe("where a pull request can be acted on", () => {
  it("offers every server holding the repository, the panel's own first", () => {
    const pickable = resolvePickableEnvironments(
      on("env-2", "a2"),
      [
        project("a1", "env-1", "github.com/acme/app"),
        project("a2", "env-2", "github.com/acme/app"),
        project("c3", "env-3", "github.com/acme/site"),
      ],
      connected("env-1", "env-2", "env-3"),
    );

    expect(pickable).toEqual([
      {
        environmentId: "env-2",
        projectId: "a2",
        workspaceRoot: "/srv/env-2/a2",
        label: "Server env-2",
      },
      {
        environmentId: "env-1",
        projectId: "a1",
        workspaceRoot: "/srv/env-1/a1",
        label: "Server env-1",
      },
    ]);
  });

  it("keeps the panel's own worktree rather than the server's first copy", () => {
    const pickable = resolvePickableEnvironments(
      on("env-1", "a1-wt"),
      [
        project("a1", "env-1", "github.com/acme/app"),
        project("a1-wt", "env-1", "github.com/acme/app"),
        project("a2", "env-2", "github.com/acme/app"),
      ],
      connected("env-1", "env-2"),
    );

    expect(pickable[0]).toEqual({
      environmentId: "env-1",
      projectId: "a1-wt",
      workspaceRoot: "/srv/env-1/a1-wt",
      label: "Server env-1",
    });
  });
});
