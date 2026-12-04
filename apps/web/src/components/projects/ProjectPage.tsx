import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowUpIcon,
  MessageSquareIcon,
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
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useProject, useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceFrame } from "../WorkspaceFrame";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ProjectContextCard } from "./ProjectContextCard";
import { ProjectInstructionsDialog, projectInstructionsOf } from "./ProjectInstructionsDialog";

export function ProjectPage(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const project = useProject(scopeProjectRef(props.environmentId, props.projectId));

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        <WorkspacePageHeader electron={isElectron} />
        <WorkspaceFrame>
          <ScrollArea className="min-h-0 flex-1" observeContent>
            <WorkspacePageContainer width="expanded" className="gap-6 pt-8">
              <Link
                to="/projects"
                className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
              >
                <ArrowLeftIcon className="size-4" />
                <T>All projects</T>
              </Link>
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
                <ProjectPageContent
                  environmentId={props.environmentId}
                  projectId={props.projectId}
                  title={project.title}
                  workspaceRoot={project.workspaceRoot}
                />
              )}
            </WorkspacePageContainer>
          </ScrollArea>
        </WorkspaceFrame>
      </div>
    </SidebarInset>
  );
}

function ProjectPageContent(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const handleNewThread = useNewThreadHandler();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const [prompt, setPrompt] = useState("");
  const [editingInstructions, setEditingInstructions] = useState(false);
  const instructions = projectInstructionsOf(settings, props.projectId);
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();

  const group = useSidebarProjectGroups().find((candidate) =>
    candidate.memberProjects.some(
      (member) => member.environmentId === props.environmentId && member.id === props.projectId,
    ),
  );

  const threads = useThreadShells()
    .filter(
      (thread) =>
        thread.environmentId === props.environmentId &&
        thread.projectId === props.projectId &&
        thread.archivedAt === null,
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const startThread = () =>
    void handleNewThread(
      scopeProjectRef(props.environmentId, props.projectId),
      prompt.trim() ? { prompt } : undefined,
    );

  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <h1 className="min-w-0 truncate text-3xl font-semibold tracking-tight">{props.title}</h1>
        {group && canPinProjectGroup(group) ? (
          <Button
            size="sm"
            variant="ghost-muted"
            className="ms-auto shrink-0"
            data-testid="project-page-pin"
            onClick={() => toggleProjectGroupPin(group)}
          >
            {group.pinned ? <PinOffIcon /> : <PinIcon />}
            {group.pinned ? <T>Unpin</T> : <T>Pin</T>}
          </Button>
        ) : null}
      </div>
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
              aria-label={gt("New thread in {project}", { project: props.title })}
              placeholder={gt("New thread in {project}", { project: props.title })}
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
              <Button type="submit" size="icon-sm" aria-label={gt("Start thread")}>
                <ArrowUpIcon />
              </Button>
            </div>
          </form>

          <section aria-labelledby="project-threads-heading" className="flex flex-col gap-1">
            <h2
              id="project-threads-heading"
              className="px-1 pb-1 text-sm font-medium text-muted-foreground"
            >
              <T>Threads</T>
            </h2>
            {threads.length === 0 ? (
              <p className="px-1 text-sm text-muted-foreground">
                <T>No threads in this project yet.</T>
              </p>
            ) : (
              <ul className="flex flex-col divide-y rounded-xl border">
                {threads.map((thread) => (
                  <li key={thread.id}>
                    <Link
                      to="/$environmentId/$threadId"
                      params={buildThreadRouteParams(
                        scopeThreadRef(thread.environmentId, thread.id),
                      )}
                      className="flex items-center gap-3 px-4 py-3 hover:bg-accent/50"
                    >
                      <MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {thread.title || gt("Untitled thread")}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {formatRelativeTimeLabel(thread.updatedAt, nowMs, messages)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <aside className="flex min-w-0 flex-col gap-4">
          <section
            className="rounded-xl border bg-card"
            aria-labelledby="project-instructions-heading"
          >
            <div className="flex items-center justify-between gap-2 px-4 py-3">
              <h2 id="project-instructions-heading" className="flex items-center gap-2 font-medium">
                <NotebookPenIcon className="size-4 text-muted-foreground" />
                <T>Instructions</T>
              </h2>
              <Button
                variant="ghost"
                size="icon-xs"
                data-testid="project-instructions-edit"
                disabled={settings === null}
                aria-label={instructions ? gt("Edit instructions") : gt("Add instructions")}
                onClick={() => setEditingInstructions(true)}
              >
                {instructions ? <PencilIcon /> : <PlusIcon />}
              </Button>
            </div>
            <p className="line-clamp-4 border-t px-4 py-3 text-sm whitespace-pre-wrap text-muted-foreground">
              {instructions || <T>Add instructions to tailor how agents work in this project.</T>}
            </p>
          </section>
          <ProjectContextCard
            environmentId={props.environmentId}
            projectId={props.projectId}
            workspaceRoot={props.workspaceRoot}
          />
        </aside>
      </div>

      {editingInstructions && settings !== null ? (
        <ProjectInstructionsDialog
          environmentId={props.environmentId}
          projectId={props.projectId}
          projectTitle={props.title}
          settings={settings}
          onClose={() => setEditingInstructions(false)}
        />
      ) : null}
    </>
  );
}
