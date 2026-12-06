import { useNavigate } from "@tanstack/react-router";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { T, part, plural, useGT, useLocale } from "gt-react";
import {
  ArrowUpDownIcon,
  Clock3Icon,
  FolderIcon,
  MessagesSquareIcon,
  MonitorIcon,
  PlusIcon,
  SearchIcon,
} from "lucide-react";
import { useState } from "react";

import { openCommandPalette } from "../../commandPaletteBus";
import { isElectron } from "../../env";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useEnvironments } from "../../state/environments";
import { useProjects, useThreadShells } from "../../state/entities";
import { ProjectFavicon } from "../ProjectFavicon";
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
import {
  latestThreadActivity,
  projectCountKey,
  projectDateLabel,
  type ProjectsSort,
  threadCountByProject,
  visibleProjectCards,
} from "./projectsPage.logic";

export function ProjectsPage() {
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const projects = useProjects();
  const threads = useThreadShells();
  const { environments } = useEnvironments();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ProjectsSort>("activity");

  const cards = visibleProjectCards(projects, {
    query,
    sort,
    activity: latestThreadActivity(threads),
    isHidden: (project) =>
      isScratchProject(project, scratchWorkspaceRootFor(project.environmentId)),
  });

  const threadCounts = threadCountByProject(threads);

  // The same project can be open on several machines; the machine name tells those cards apart.
  const showMachine = new Set(projects.map((project) => project.environmentId)).size > 1;

  const machineLabel = (environmentId: string) =>
    environments.find((entry) => entry.environmentId === environmentId)?.label ?? null;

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
                    const machine = showMachine ? machineLabel(project.environmentId) : null;
                    const threadCount = threadCounts.get(projectCountKey(project)) ?? 0;

                    return (
                      <li key={`${project.environmentId}:${project.id}`}>
                        <button
                          type="button"
                          data-testid="projects-page-card"
                          className="flex size-full cursor-pointer flex-col rounded-xl border bg-card text-start text-card-foreground shadow-xs/5 outline-none transition-colors hover:border-foreground/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                          onClick={() =>
                            void navigate({
                              to: "/projects/$environmentId/$projectId",
                              params: {
                                environmentId: project.environmentId,
                                projectId: project.id,
                              },
                            })
                          }
                        >
                          <span className="flex min-w-0 items-start gap-3 p-4">
                            <span className="grid size-9 shrink-0 place-items-center rounded-lg border bg-background">
                              <ProjectFavicon project={project} className="size-4" />
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col gap-1">
                              <span className="truncate text-sm font-semibold">
                                {project.title}
                              </span>
                              <span className="truncate text-sm text-muted-foreground">
                                {project.workspaceRoot}
                              </span>
                            </span>
                          </span>
                          <span className="mt-auto flex min-w-0 items-center gap-3 border-t px-4 py-2.5 text-xs text-muted-foreground">
                            <span className="flex shrink-0 items-center gap-1.5">
                              <MessagesSquareIcon aria-hidden className="size-3.5" />
                              {gt`${plural(
                                { count: threadCount },
                                {
                                  one: part`${{ count: threadCount }} thread`,
                                  other: part`${{ count: threadCount }} threads`,
                                },
                              )}`}
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5">
                              <Clock3Icon aria-hidden className="size-3.5" />
                              {projectDateLabel(lastActivity, locale)}
                            </span>
                            {machine ? (
                              <span className="flex min-w-0 items-center gap-1.5">
                                <MonitorIcon aria-hidden className="size-3.5 shrink-0" />
                                <span className="truncate">{machine}</span>
                              </span>
                            ) : null}
                          </span>
                        </button>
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
