import { isListedThreadLineage } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  ArrowUpIcon,
  FolderPlusIcon,
  NotebookPenIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
} from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { useProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { openProjectNestingDialog, useProjectNestingSupported } from "../../projectNesting";
import { useProject, useProjects, useQuietThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceFrame } from "../WorkspaceFrame";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ProjectContextCard } from "./ProjectContextCard";
import { ProjectDropTarget } from "./ProjectDropTarget";
import { familyThreads, type ProjectFamily, projectFamily } from "./projectFamily.logic";
import { InstructionsScope, ProjectBreadcrumbs, SubProjectCards } from "./ProjectFamilySections";
import { ProjectInstructionsDialog, projectInstructionsOf } from "./ProjectInstructionsDialog";
import { projectWorkspaces, projectTreeStats, projectCountKey } from "./projectsPage.logic";
import { ProjectWorkspaceMenu } from "./ProjectWorkspaceMenu";
import { ProjectThreadList } from "./ProjectThreadList";

export function ProjectPage(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const project = useProject(scopeProjectRef(props.environmentId, props.projectId));
  const projects = useProjects();
  const family = projectFamily(projects, props.environmentId, props.projectId);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        <WorkspacePageHeader electron={isElectron} />
        <WorkspaceFrame>
          <ScrollArea className="min-h-0 flex-1" observeContent>
            <WorkspacePageContainer width="expanded" className="gap-6 pt-8">
              <ProjectBreadcrumbs ancestors={family.ancestors} title={project?.title ?? ""} />
              {project === null ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>
                      <T>Project not found</T>
                    </EmptyTitle>
                    <EmptyDescription>
                      <T>It may have been removed, or its machine is not connected.</T>
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <ProjectPageContent project={project} projects={projects} family={family} />
              )}
            </WorkspacePageContainer>
          </ScrollArea>
        </WorkspaceFrame>
      </div>
    </SidebarInset>
  );
}

function ProjectPageContent(props: {
  readonly project: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly family: ProjectFamily<EnvironmentProject>;
}) {
  const group = useProjectGroups().find((candidate) =>
    candidate.memberProjects.some(
      (member) =>
        member.environmentId === props.project.environmentId && member.id === props.project.id,
    ),
  );

  const workspaces =
    group && !props.project.isScratch && props.project.archivedAt == null
      ? projectWorkspaces(group)
      : [];

  const combined = workspaces.length > 1;
  const [target, setTarget] = useState("");

  const active =
    workspaces.find((workspace) => workspace.key === target) ??
    workspaces.find(
      ({ project }) =>
        project.environmentId === props.project.environmentId && project.id === props.project.id,
    );

  const project = active?.project ?? props.project;
  const title = combined && group ? group.displayName : project.title;

  const families = (combined ? workspaces : [{ project, key: "", label: null }]).map(
    (workspace) => {
      const member = workspace.project;

      const family =
        member.environmentId === props.project.environmentId && member.id === props.project.id
          ? props.family
          : projectFamily(props.projects, member.environmentId, member.id);

      return {
        ...family,
        machine: workspace.label,
        environmentId: member.environmentId,
        projectId: member.id,
        workspaceKey: workspace.key,
      };
    },
  );

  const family = families.find((entry) => entry.workspaceKey === active?.key) ?? props.family;
  const environmentId = project.environmentId;
  const projectId = project.id;
  const isChat = project.isScratch === true;
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const handleNewThread = useNewThreadHandler();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const [prompt, setPrompt] = useState("");
  const [editingInstructions, setEditingInstructions] = useState(false);
  const instructions = projectInstructionsOf(settings, projectId);
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const canNest = useProjectNestingSupported(environmentId) && !isChat;
  const hasSubProjects = family.subProjectPaths.size > 0;

  // Subagents, side chats and workflow steps live under their thread, not in project lists.
  const allThreads = useQuietThreadShells().filter(
    (thread) => thread.archivedAt === null && isListedThreadLineage(thread.lineage),
  );

  const threads = familyThreads(allThreads, families);

  const inheritedInstructions = family.ancestors.flatMap((ancestor) => {
    const text = projectInstructionsOf(settings, ancestor.id);

    return text ? [{ ancestor, text }] : [];
  });

  const startThread = () =>
    void handleNewThread(
      scopeProjectRef(environmentId, projectId),
      prompt.trim()
        ? { prompt, sendPrompt: true, manualEnvironment: combined }
        : { manualEnvironment: combined },
    );

  return (
    <ProjectDropTarget project={project} projects={props.projects} enabled={canNest}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h1 className="min-w-0 truncate text-3xl font-semibold tracking-tight">{title}</h1>
        <div className="ms-auto flex shrink-0 items-center gap-1">
          {canNest && project.archivedAt == null ? (
            <Button
              size="sm"
              variant="ghost-muted"
              data-testid="project-page-new-sub-project"
              onClick={() =>
                openProjectNestingDialog({ kind: "new-sub-project", environmentId, projectId })
              }
            >
              <FolderPlusIcon />
              <T>New sub-project</T>
            </Button>
          ) : null}
          {group && canPinProjectGroup(group) ? (
            <Button
              size="sm"
              variant="ghost-muted"
              data-testid="project-page-pin"
              onClick={() => toggleProjectGroupPin(group)}
            >
              {group.pinned ? <PinOffIcon /> : <PinIcon />}
              {group.pinned ? <T>Unpin</T> : <T>Pin</T>}
            </Button>
          ) : null}
        </div>
      </div>
      {combined && active ? (
        <div className="-mt-4 flex min-w-0 items-center gap-2">
          <ProjectWorkspaceMenu workspaces={workspaces} value={active.key} onChange={setTarget} />
          <span className="truncate text-xs text-muted-foreground">{project.workspaceRoot}</span>
        </div>
      ) : null}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-6">
          <form
            className="flex flex-col gap-2 rounded-xl border bg-card p-3 focus-within:border-ring"
            onSubmit={(event) => {
              event.preventDefault();
              startThread();
            }}
          >
            <textarea
              aria-label={gt`New thread in ${{ project: title }}`}
              placeholder={gt`New thread in ${{ project: title }}`}
              className="min-h-16 w-full resize-none bg-transparent px-1 text-sm outline-none placeholder:text-muted-foreground"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing)
                  return;
                event.preventDefault();
                startThread();
              }}
            />
            <div className="flex justify-end">
              <Button type="submit" size="icon-sm" aria-label={gt`Start thread`}>
                <ArrowUpIcon />
              </Button>
            </div>
          </form>

          <SubProjectCards
            subProjects={families.flatMap((entry) => entry.children)}
            machines={
              new Map(
                families.flatMap((entry) =>
                  entry.children.map((child) => [projectCountKey(child), entry.machine] as const),
                ),
              )
            }
            stats={projectTreeStats(props.projects, allThreads)}
          />

          <ProjectThreadList
            environmentId={props.project.environmentId}
            projectId={props.project.id}
            threads={threads}
            workspaces={workspaces}
            hasSubProjects={families.some((entry) => entry.subProjectPaths.size > 0)}
            isChat={isChat}
            nowMs={nowMs}
          />
        </div>

        <aside key={active?.key} className="flex min-w-0 flex-col gap-4">
          <section
            className="rounded-xl border bg-card"
            aria-labelledby="project-instructions-heading"
          >
            <div className="flex items-center justify-between gap-2 px-4 py-3">
              <h2 id="project-instructions-heading" className="flex items-center gap-2 font-medium">
                <NotebookPenIcon className="size-4 text-muted-foreground" />
                <T>Instructions</T>
              </h2>
              {combined ? (
                <span className="ms-auto truncate text-xs text-muted-foreground">
                  {active?.label}
                </span>
              ) : null}
              <Button
                variant="ghost"
                size="icon-xs"
                data-testid="project-instructions-edit"
                disabled={settings === null}
                aria-label={instructions ? gt`Edit instructions` : gt`Add instructions`}
                onClick={() => setEditingInstructions(true)}
              >
                {instructions ? <PencilIcon /> : <PlusIcon />}
              </Button>
            </div>
            <InstructionsScope
              title={project.title}
              hasParent={family.ancestors.length > 0}
              hasSubProjects={hasSubProjects}
            />
            <p className="line-clamp-4 border-t px-4 py-3 text-sm whitespace-pre-wrap text-muted-foreground">
              {instructions || <T>Add instructions to tailor how agents work in this project.</T>}
            </p>
            {inheritedInstructions.map(({ ancestor, text }) => (
              <div
                key={ancestor.id}
                data-testid="project-inherited-instructions"
                className="flex flex-col gap-1 border-t px-4 py-3"
              >
                <Link
                  to="/projects/$environmentId/$projectId"
                  params={{ environmentId, projectId: ancestor.id }}
                  className="w-fit text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  {gt`Inherited from ${{ project: ancestor.title }}`}
                </Link>
                <p className="line-clamp-4 text-sm whitespace-pre-wrap text-muted-foreground">
                  {text}
                </p>
              </div>
            ))}
          </section>
          <ProjectContextCard
            environmentId={environmentId}
            projectId={projectId}
            workspaceRoot={project.workspaceRoot}
            ancestors={family.ancestors}
          />
        </aside>
      </div>

      {editingInstructions && settings !== null ? (
        <ProjectInstructionsDialog
          key={active?.key}
          environmentId={environmentId}
          projectId={projectId}
          projectTitle={project.title}
          settings={settings}
          onClose={() => setEditingInstructions(false)}
        />
      ) : null}
    </ProjectDropTarget>
  );
}
