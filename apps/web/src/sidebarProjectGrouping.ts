import type {
  EnvironmentId,
  ScopedProjectRef,
  SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import {
  buildProjectGroups,
  buildProjectGroupTree,
  derivePhysicalProjectKey,
  isPickableProjectMember,
  resolveScratchProjectScopeKey,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
  type ProjectGroupTreeNode,
} from "@t3tools/client-runtime/state/project-grouping";
import { groupBy } from "effect/Array";
import { msg, type Msg } from "gt-react";

import { m, type MessageResolver } from "./i18n/messages";
import type { Project } from "./types";

export const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string | Msg> = {
  repository: msg({ context: "sidebar project grouping mode" })`Group by repository`,
  repository_path: msg({ context: "sidebar project grouping mode" })`Group by repository path`,
  separate: msg({ context: "sidebar project grouping mode" })`Keep separate`,
};

export function withProjectGroupingOverride(
  overrides: Readonly<Record<string, SidebarProjectGroupingMode>> | undefined,
  overrideKey: string,
  selection: SidebarProjectGroupingMode | "inherit",
) {
  const next = { ...overrides };

  if (selection === "inherit") delete next[overrideKey];
  else next[overrideKey] = selection;

  return next;
}

export type EnvironmentPresence = "local-only" | "remote-only" | "mixed";

export interface SidebarProjectGroupMember extends Project {
  physicalProjectKey: string;
  environmentLabel: string | null;
}

export interface SidebarProjectSnapshot extends Project {
  projectKey: string;
  displayName: string;
  groupedProjectCount: number;
  environmentPresence: EnvironmentPresence;
  allRemoteMembersAreDesktopLocal: boolean;
  allRemoteMembersAreWsl: boolean;
  memberProjects: readonly SidebarProjectGroupMember[];
  memberProjectRefs: readonly ScopedProjectRef[];
  remoteEnvironmentLabels: readonly string[];
  pinned: boolean;
  archived: boolean;
  /** Set only on a sub-project's group: the group holding its parent. */
  parentProjectKey?: string;
  /** Set only on a sub-project's group: names from the outermost project down, " / " between. */
  pathLabel?: string;
}

export interface SidebarProjectFolder extends SidebarProjectSnapshot {
  device?: { label: string; projectKey: string };
}

function matchingProjectRoots(
  roots: readonly SidebarProjectSnapshot[],
  settings: ProjectGroupingSettings,
) {
  const byName = groupBy(
    roots.filter((group) => !group.isScratch && group.displayName.trim()),
    (group) => group.displayName.trim().toLowerCase(),
  );

  const matches = new Map<string, SidebarProjectSnapshot[]>();

  for (const candidates of Object.values(byName)) {
    if (candidates.length < 2) continue;
    const members = candidates.flatMap((group) => group.memberProjects);

    if (new Set(members.map((member) => member.environmentId)).size !== members.length) continue;

    const allowsGrouping = members.every(
      (member) =>
        (settings.sidebarProjectGroupingOverrides[member.physicalProjectKey] ??
          settings.sidebarProjectGroupingMode) === "repository",
    );

    if (!allowsGrouping) continue;

    // Known copies already share a repository key. Two different keys mean different repositories.
    const repositories = candidates.filter(
      (group) => group.projectKey !== group.memberProjects[0]?.physicalProjectKey,
    );

    if (repositories.length > 1) continue;

    for (const group of candidates) matches.set(group.projectKey, candidates);
  }

  return matches;
}

function deviceFolderLabels(members: readonly SidebarProjectGroupMember[]) {
  const labels = new Map<EnvironmentId, string>();

  const byLabel = groupBy(
    members,
    (member) => member.environmentLabel?.trim() || member.environmentId,
  );

  for (const [label, projects] of Object.entries(byLabel)) {
    const ids = [...new Set(projects.map((project) => project.environmentId))].sort();
    ids.forEach((id, index) => labels.set(id, ids.length > 1 ? `${label} · ${index + 1}` : label));
  }

  return labels;
}

/** Only the sidebar combines matching folder names. Keep settings and thread targets tied to
 * the original project on each machine, including when a repository has several checkouts. */
export function buildSidebarProjectFolders(
  groups: readonly SidebarProjectSnapshot[],
  settings: ProjectGroupingSettings,
  primaryEnvironmentId: EnvironmentId | null,
) {
  const tree = buildProjectGroupTree(groups, sidebarProjectTreeNode);
  const roots = groups.filter((group) => !tree.parentOf(group.projectKey));
  const matches = matchingProjectRoots(roots, settings);
  const rootGroups: SidebarProjectSnapshot[] = [];
  const folders: SidebarProjectFolder[] = [];
  const scopeByProjectKey = new Map<string, SidebarProjectSnapshot>();

  for (const root of roots) {
    const copies = matches.get(root.projectKey) ?? [root];

    if (copies[0] !== root) continue;

    const members =
      copies.length === 1 ? root.memberProjects : copies.flatMap((copy) => copy.memberProjects);

    const split =
      !root.isScratch && members.some((member) => member.environmentId !== root.environmentId);

    const labels = split ? deviceFolderLabels(members) : null;
    let folder = root;

    if (labels) {
      const source =
        copies.find((copy) => copy.environmentId === primaryEnvironmentId) ??
        copies.toSorted((a, b) => a.projectKey.localeCompare(b.projectKey))[0]!;

      folder = {
        ...source,
        memberProjects: members,
        // Each device row owns its threads, including refs for deduplicated checkouts.
        memberProjectRefs: [],
        groupedProjectCount: members.length,
        pinned: copies.some((copy) => copy.pinned),
      };
    }

    rootGroups.push(folder);
    folders.push(folder);

    for (const copy of copies) {
      scopeByProjectKey.set(copy.projectKey, folder);
      const deviceKeys = new Map<EnvironmentId, string>();

      if (labels) {
        for (const projects of Object.values(
          groupBy(copy.memberProjects, (member) => member.environmentId),
        )) {
          const { environmentId } = projects[0];

          const project =
            selectGroupDefaultProject(projects.filter(isPickableProjectMember)) ??
            selectGroupDefaultProject(projects)!;

          const key = JSON.stringify([copy.projectKey, environmentId]);
          deviceKeys.set(environmentId, key);
          folders.push({
            ...copy,
            ...project,
            projectKey: key,
            parentProjectKey: folder.projectKey,
            device: { label: labels.get(environmentId)!, projectKey: copy.projectKey },
            memberProjects: projects,
            memberProjectRefs: copy.memberProjectRefs.filter(
              (ref) => ref.environmentId === environmentId,
            ),
            groupedProjectCount: projects.length,
            pinned: false,
            archived: !projects.some(isPickableProjectMember),
          });
        }
      }

      for (const child of tree.descendants(copy.projectKey)) {
        scopeByProjectKey.set(child.projectKey, folder);
        const deviceKey = deviceKeys.get(child.environmentId);
        folders.push(
          deviceKey && child.parentProjectKey === copy.projectKey
            ? { ...child, parentProjectKey: deviceKey }
            : child,
        );
      }
    }
  }

  return { folders, rootGroups, scopeByProjectKey };
}

/** What pickers call a group: its path when it is a sub-project. */
export function sidebarProjectLabel(
  group: Pick<SidebarProjectSnapshot, "displayName" | "pathLabel">,
) {
  return group.pathLabel ?? group.displayName;
}

/** A group's place in `buildProjectGroupTree` from client-runtime. */
export function sidebarProjectTreeNode(group: SidebarProjectSnapshot): ProjectGroupTreeNode {
  return {
    key: group.projectKey,
    label: group.displayName,
    parentKey: group.parentProjectKey ?? null,
  };
}

export function projectGroupsSpanEnvironments(
  groups: ReadonlyArray<Pick<SidebarProjectSnapshot, "memberProjects">>,
): boolean {
  const environmentIds = new Set<EnvironmentId>();

  for (const group of groups) {
    for (const member of group.memberProjects) {
      environmentIds.add(member.environmentId);

      if (environmentIds.size > 1) return true;
    }
  }

  return false;
}

export interface SidebarProjectPickerEntry {
  group: SidebarProjectSnapshot;
  targetProject: SidebarProjectGroupMember;
  isPreferred: boolean;
  /** The path for a sub-project, the group's name otherwise. */
  label: string;
}

export function getSidebarProjectSettingsKey(
  group: SidebarProjectFolder,
  settings: ProjectGroupingSettings,
  projects: ReadonlyArray<Project>,
  projectRef?: ScopedProjectRef,
): string {
  if (!group.isScratch) return group.device?.projectKey ?? group.projectKey;

  const project =
    group.memberProjects.find(
      (member) =>
        member.environmentId === projectRef?.environmentId && member.id === projectRef.projectId,
    ) ??
    group.memberProjects.find((member) => member.environmentId === projectRef?.environmentId) ??
    group;

  return (
    buildPhysicalToLogicalProjectKeyMap({ projects, settings, primaryEnvironmentId: null }).get(
      derivePhysicalProjectKey(project),
    ) ?? group.projectKey
  );
}

function resolveSidebarProjectScopeKey(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly key: string | null;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string | null {
  if (input.key === null) return null;

  const group =
    input.groups.find((candidate) => candidate.projectKey === input.key) ??
    input.groups.find(
      (candidate) =>
        candidate.isScratch &&
        resolveScratchProjectScopeKey(input.key, candidate.memberProjects, input.settings) ===
          candidate.projectKey,
    );

  return group?.projectKey ?? (input.canClearMissingScope ? null : input.key);
}

export function resolveSidebarProjectScopeKeys(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string[] {
  return [
    ...new Set(input.keys.flatMap((key) => resolveSidebarProjectScopeKey({ ...input, key }) ?? [])),
  ];
}

export function buildPhysicalToLogicalProjectKeyMap(input: {
  projects: ReadonlyArray<Project>;
  settings: ProjectGroupingSettings;
  primaryEnvironmentId: EnvironmentId | null;
}): Map<string, string> {
  const mapping = new Map<string, string>();

  const groups = buildProjectGroups({
    projects: input.projects,
    settings: input.settings,
    preferredEnvironmentId: input.primaryEnvironmentId,
  });

  for (const group of groups) {
    for (const member of group.members) {
      mapping.set(member.physicalProjectKey, group.key);
    }
  }

  return mapping;
}

export function buildSidebarProjectSnapshots(
  input: {
    projects: ReadonlyArray<Project>;
    settings: ProjectGroupingSettings;
    groupScratchProjects?: boolean;
    primaryEnvironmentId: EnvironmentId | null;
    resolveEnvironmentLabel: (environmentId: EnvironmentId) => string | null;
    isDesktopLocalEnvironment?: (environmentId: EnvironmentId) => boolean;
    isWslEnvironment?: (environmentId: EnvironmentId) => boolean;
  },
  resolve: MessageResolver = m,
): SidebarProjectSnapshot[] {
  return buildProjectGroups(
    {
      projects: input.projects,
      groupScratchProjects: input.groupScratchProjects ?? false,
      settings: input.settings,
      preferredEnvironmentId: input.primaryEnvironmentId,
    },
    resolve,
  ).map((group): SidebarProjectSnapshot => {
    const members = group.members.map(
      ({ physicalProjectKey, project }): SidebarProjectGroupMember => ({
        ...project,
        physicalProjectKey,
        environmentLabel: input.resolveEnvironmentLabel(project.environmentId),
      }),
    );

    const representative =
      members.find(
        (member) =>
          member.environmentId === group.representative.environmentId &&
          member.id === group.representative.id,
      ) ?? members[0]!;

    const hasLocal =
      input.primaryEnvironmentId !== null &&
      members.some((member) => member.environmentId === input.primaryEnvironmentId);

    const hasRemote =
      input.primaryEnvironmentId !== null
        ? members.some((member) => member.environmentId !== input.primaryEnvironmentId)
        : false;

    const remoteMembers = members.filter(
      (member) =>
        input.primaryEnvironmentId !== null && member.environmentId !== input.primaryEnvironmentId,
    );

    const remoteEnvironmentLabels = remoteMembers
      .flatMap((member) => (member.environmentLabel ? [member.environmentLabel] : []))
      .filter((label, index, labels) => labels.indexOf(label) === index);

    const isDesktopLocal = input.isDesktopLocalEnvironment ?? (() => false);
    const isWsl = input.isWslEnvironment ?? (() => false);

    const allRemoteMembersAreDesktopLocal =
      remoteMembers.length > 0 &&
      remoteMembers.every((member) => isDesktopLocal(member.environmentId));

    const allRemoteMembersAreWsl =
      remoteMembers.length > 0 && remoteMembers.every((member) => isWsl(member.environmentId));

    const snapshot: SidebarProjectSnapshot = {
      ...representative,
      projectKey: group.key,
      displayName: group.label,
      groupedProjectCount: members.length,
      environmentPresence:
        hasLocal && hasRemote ? "mixed" : hasRemote ? "remote-only" : "local-only",
      allRemoteMembersAreDesktopLocal,
      allRemoteMembersAreWsl,
      memberProjects: members,
      memberProjectRefs: group.memberProjectRefs,
      remoteEnvironmentLabels,
      pinned: group.pinned,
      archived: group.archived,
    };

    if (group.parentKey !== null) {
      snapshot.parentProjectKey = group.parentKey;
      snapshot.pathLabel = group.pathLabel;
    }

    return snapshot;
  });
}

export function buildSidebarProjectPickerEntries(input: {
  groups: ReadonlyArray<SidebarProjectSnapshot>;
  preferredProjectRef: ScopedProjectRef | null;
}) {
  const preferredProjectRef = input.preferredProjectRef;

  const entries = input.groups.flatMap((group): SidebarProjectPickerEntry[] => {
    const members = group.memberProjects.filter(isPickableProjectMember);

    const isPreferred = preferredProjectRef
      ? group.memberProjectRefs.some(
          (projectRef) =>
            projectRef.environmentId === preferredProjectRef.environmentId &&
            projectRef.projectId === preferredProjectRef.projectId,
        )
      : false;

    const preferredProject = preferredProjectRef
      ? (members.find(
          (project) =>
            project.environmentId === preferredProjectRef.environmentId &&
            project.id === preferredProjectRef.projectId,
        ) ??
        selectGroupDefaultProject(
          members.filter((project) => project.environmentId === preferredProjectRef.environmentId),
        ))
      : null;

    const targetProject =
      preferredProject ??
      members.find(
        (project) => project.environmentId === group.environmentId && project.id === group.id,
      ) ??
      members[0];

    if (!targetProject) return [];

    return [{ group, targetProject, isPreferred, label: sidebarProjectLabel(group) }];
  });

  // The current project leads, even ahead of pinned projects.
  const preferred = entries.find((entry) => entry.isPreferred);

  if (!preferred) return entries;

  return [preferred, ...entries.filter((entry) => entry !== preferred)];
}
