import { useNavigate } from "@tanstack/react-router";
import type { ProjectId } from "@t3tools/contracts";
import { part, plural, useGT, useLocale } from "gt-react";
import { Clock3Icon, MessagesSquareIcon, MonitorIcon } from "lucide-react";

import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { projectDateLabel } from "./projectsPage.logic";

/** Opens the project's page. `label` is the title, or the path for a sub-project. */
export function ProjectCard(props: {
  readonly project: ProjectFaviconProject & { readonly id: ProjectId };
  readonly label: string;
  readonly threadCount: number;
  readonly lastActivity: string;
  readonly machine: string | null;
}) {
  const gt = useGT();
  const locale = useLocale();
  const navigate = useNavigate();
  const { project, threadCount } = props;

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
      <span className="flex min-w-0 items-start gap-3 p-4">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg border bg-background">
          <ProjectFavicon project={project} className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate text-sm font-semibold">{props.label}</span>
          <span className="truncate text-sm text-muted-foreground">{project.workspaceRoot}</span>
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
          {projectDateLabel(props.lastActivity, locale)}
        </span>
        {props.machine ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <MonitorIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{props.machine}</span>
          </span>
        ) : null}
      </span>
    </button>
  );
}
