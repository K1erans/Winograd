import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { T, useGT } from "gt-react";
import { ArrowUpDownIcon, FolderIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useState } from "react";

import { openCommandPalette } from "../../commandPaletteBus";
import { isElectron } from "../../env";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import {
  Menu,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceFrame } from "../WorkspaceFrame";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ProjectCard } from "./ProjectCard";
import {
  projectCountKey,
  type ProjectsSort,
  projectTreeStats,
  projectGroupCard,
  visibleProjectCards,
} from "./projectsPage.logic";

export function ProjectsPage() {
  const gt = useGT();
  const projects = useProjects();

  // Subagents, side chats and workflow steps live under their thread, not in project lists.
  const threads = useQuietThreadShells().filter(
    (thread) => thread.archivedAt === null && isListedThreadLineage(thread.lineage),
  );

  const groups = useProjectGroups();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ProjectsSort>("activity");

  const stats = projectTreeStats(projects, threads);

  const searching = query.trim() !== "";

  // Sub-projects live on their parent's page; a search still reaches them.
  const entries = groups.map((group) => projectGroupCard(group, stats));

  const cards = visibleProjectCards(entries, {
    query,
    sort,
    activity: stats.activity,
    isHidden: (project) =>
      project.workspaces.length === 0 ||
      isScratchProject(project, scratchWorkspaceRootFor(project.environmentId)) ||
      (!searching && stats.pathLabels.has(projectCountKey(project))),
  });

  const showMachine = new Set(projects.map((project) => project.environmentId)).size > 1;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        <WorkspacePageHeader electron={isElectron} className="gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted">
            <FolderIcon aria-hidden className="size-3.5 text-muted-foreground" />
          </span>
          <h1 className="shrink-0 text-sm font-semibold">
            <T>Projects</T>
          </h1>
          <div className="ms-auto flex min-w-0 items-center gap-1">
            <InputGroup className="w-52 max-sm:hidden">
              <InputGroupAddon>
                <SearchIcon aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                size="sm"
                type="text"
                role="searchbox"
                value={query}
                placeholder={gt`Search projects`}
                aria-label={gt`Search projects`}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setQuery("");
                }}
              />
            </InputGroup>
            <Menu>
              <MenuTrigger
                render={
                  <Button size="icon-sm" variant="ghost-muted" aria-label={gt`Sort projects`} />
                }
              >
                <ArrowUpDownIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuGroupLabel>
                  <T>Sort by</T>
                </MenuGroupLabel>
                <MenuRadioGroup
                  value={sort}
                  // SAFETY: the group only offers ProjectsSort item values.
                  onValueChange={(value) => setSort(value as ProjectsSort)}
                >
                  <MenuRadioItem value="activity">
                    <T>Recent activity</T>
                  </MenuRadioItem>
                  <MenuRadioItem value="name">
                    <T>Name</T>
                  </MenuRadioItem>
                  <MenuRadioItem value="created">
                    <T>Date created</T>
                  </MenuRadioItem>
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
            <Button
              size="sm"
              variant="outline"
              className="ms-1"
              data-testid="projects-page-new"
              onClick={() => openCommandPalette({ open: "add-project" })}
            >
              <PlusIcon />
              <T>New project</T>
            </Button>
          </div>
        </WorkspacePageHeader>
        <WorkspaceFrame>
          <ScrollArea className="min-h-0 flex-1" observeContent>
            <WorkspacePageContainer className="gap-8 pt-8">
              {cards.length === 0 ? (
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <FolderIcon />
                    </EmptyMedia>
                    <EmptyTitle>
                      {query.trim() ? <T>No matching projects</T> : <T>No projects yet</T>}
                    </EmptyTitle>
                    <EmptyDescription>
                      {query.trim() ? (
                        <T>Try another name.</T>
                      ) : (
                        <T>Add a folder or repository to start working in it.</T>
                      )}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <ul className="grid gap-3 sm:grid-cols-2">
                  {cards.map(({ project, lastActivity }) => {
                    const key = projectCountKey(project);

                    const { workspaces } = project;

                    return (
                      <li key={project.projectKey}>
                        <ProjectCard
                          project={project}
                          label={stats.pathLabels.get(key) ?? project.title}
                          threadCount={project.threadCount}
                          lastActivity={lastActivity}
                          machine={
                            showMachine && workspaces.length === 1
                              ? (workspaces[0]?.label ?? null)
                              : null
                          }
                          workspaces={workspaces}
                        />
                      </li>
                    );
                  })}
                </ul>
              )}
            </WorkspacePageContainer>
          </ScrollArea>
        </WorkspaceFrame>
      </div>
    </SidebarInset>
  );
}
