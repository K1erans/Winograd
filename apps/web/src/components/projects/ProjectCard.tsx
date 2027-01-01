import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import { useNavigate } from "@tanstack/react-router";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { part, plural, useGT, useLocale } from "gt-react";
import { Clock3Icon, MessagesSquareIcon, MonitorIcon } from "lucide-react";

import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { projectDateLabel, type ProjectWorkspace } from "./projectsPage.logic";

/** Opens the project's page. `label` is the title, or the path for a sub-project. */
export function ProjectCard(props: {
  readonly project: ProjectFaviconProject & { readonly id: ProjectId };
  readonly label: string;
  readonly threadCount: number;
  readonly lastActivity: string;
  readonly machine: string | null;
  readonly workspaces?: ReadonlyArray<ProjectWorkspace & { readonly threadCount: number }>;
}) {
  const locale = useLocale();
  const navigate = useNavigate();
  const { project, threadCount } = props;

  const combined = props.workspaces && props.workspaces.length > 1 ? props.workspaces : null;

  const summary = (
    <span className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <MessagesSquareIcon aria-hidden className="size-3.5" />
        <ThreadCount count={threadCount} />
      </span>
      <span className="flex items-center gap-1.5">
        <Clock3Icon aria-hidden className="size-3.5" />
        {projectDateLabel(props.lastActivity, locale)}
      </span>
    </span>
  );

  return (
    <button
      type="button"
      data-testid="projects-page-card"
      className="flex size-full cursor-pointer flex-col rounded-xl border bg-card text-start text-card-foreground shadow-xs/5 outline-none transition-colors hover:border-foreground/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onClick={() =>
        void navigate({
          to: "/projects/$environmentId/$projectId",
          params: { environmentId: project.environmentId, projectId: project.id },
        })
      }
    >
      <span className="flex w-full min-w-0 items-start gap-3 p-4">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg border bg-background">
          <ProjectFavicon
            project={project}
            className="size-4"
            fallbackProjects={
              combined
                ? groupIconFallbacks(
                    combined.map((workspace) => workspace.project),
                    project,
                  )
                : []
            }
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate text-sm font-semibold">{props.label}</span>
          {combined ? (
            summary
          ) : (
            <span className="truncate text-sm text-muted-foreground">{project.workspaceRoot}</span>
          )}
        </span>
      </span>
      {combined ? (
        <span className="mt-auto flex w-full flex-col gap-2 border-t px-4 py-2.5 text-xs text-muted-foreground">
          {combined.map(({ key, label, threadCount: count }) => (
            <span key={key} className="flex items-center gap-2">
              <MonitorIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{label}</span>
              <span className="shrink-0 tabular-nums">
                <ThreadCount count={count} />
              </span>
            </span>
          ))}
        </span>
      ) : (
        <span className="mt-auto flex w-full min-w-0 items-center gap-3 border-t px-4 py-2.5 text-xs text-muted-foreground">
          {summary}
          {props.machine ? (
            <span className="flex min-w-0 items-center gap-1.5">
              <MonitorIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate">{props.machine}</span>
            </span>
          ) : null}
        </span>
      )}
    </button>
  );
}

function ThreadCount({ count }: { readonly count: number }) {
  const gt = useGT();

  return gt`${plural(
    { count },
    {
      one: part`${{ count }} thread`,
      other: part`${{ count }} threads`,
    },
  )}`;
}
