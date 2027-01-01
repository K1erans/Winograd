import { Link } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";

import type { ProjectFaviconProject } from "../ProjectFavicon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { ProjectCard } from "./ProjectCard";
import { type ProjectCardSource, projectCountKey, visibleProjectCards } from "./projectsPage.logic";

interface PageProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
}

const linkClassName = "text-muted-foreground hover:text-foreground";

/** The "All projects" back link, or the full path when the project sits inside others. */
export function ProjectBreadcrumbs(props: {
  readonly ancestors: ReadonlyArray<PageProject>;
  readonly title: string;
}) {
  const gt = useGT();

  if (props.ancestors.length === 0) {
    return (
      <Link
        to="/projects"
        className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon className="size-4" />
        <T>All projects</T>
      </Link>
    );
  }

  return (
    <WorkspaceBreadcrumb ariaLabel={gt`Project path`}>
      <WorkspaceBreadcrumbItem>
        <Link to="/projects" className={linkClassName}>
          <WorkspaceBreadcrumbText>
            <T>All projects</T>
          </WorkspaceBreadcrumbText>
        </Link>
      </WorkspaceBreadcrumbItem>
      {props.ancestors.map((ancestor) => (
        <AncestorCrumb key={ancestor.id} ancestor={ancestor} />
      ))}
      <WorkspaceBreadcrumbSeparator />
      <WorkspaceBreadcrumbItem current>
        <WorkspaceBreadcrumbText>{props.title}</WorkspaceBreadcrumbText>
      </WorkspaceBreadcrumbItem>
    </WorkspaceBreadcrumb>
  );
}

function AncestorCrumb(props: { readonly ancestor: PageProject }) {
  return (
    <>
      <WorkspaceBreadcrumbSeparator />
      <WorkspaceBreadcrumbItem>
        <Link
          to="/projects/$environmentId/$projectId"
          params={{ environmentId: props.ancestor.environmentId, projectId: props.ancestor.id }}
          className={linkClassName}
        >
          <WorkspaceBreadcrumbText>{props.ancestor.title}</WorkspaceBreadcrumbText>
        </Link>
      </WorkspaceBreadcrumbItem>
    </>
  );
}

/** Cards for the project's direct sub-projects; counts and activity cover each one's own sub-projects. */
export function SubProjectCards(props: {
  readonly subProjects: ReadonlyArray<ProjectCardSource & ProjectFaviconProject>;
  readonly machines?: ReadonlyMap<string, string | null>;
  readonly stats: {
    readonly threadCounts: ReadonlyMap<string, number>;
    readonly activity: ReadonlyMap<string, string>;
  };
}) {
  if (props.subProjects.length === 0) return null;

  const cards = visibleProjectCards(props.subProjects, {
    query: "",
    sort: "activity",
    activity: props.stats.activity,
    isHidden: () => false,
  });

  return (
    <section aria-labelledby="project-sub-projects-heading" className="flex flex-col gap-1">
      <h2
        id="project-sub-projects-heading"
        className="px-1 pb-1 text-sm font-medium text-muted-foreground"
      >
        <T>Sub-projects</T>
      </h2>
      <ul className="grid gap-3 sm:grid-cols-2">
        {cards.map(({ project, lastActivity }) => (
          <li key={projectCountKey(project)}>
            <ProjectCard
              project={project}
              label={project.title}
              threadCount={props.stats.threadCounts.get(projectCountKey(project)) ?? 0}
              lastActivity={lastActivity}
              machine={props.machines?.get(projectCountKey(project)) ?? null}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Which threads the instructions reach; a project outside any tree shows nothing, as before. */
export function InstructionsScope(props: {
  readonly title: string;
  readonly hasParent: boolean;
  readonly hasSubProjects: boolean;
}) {
  const gt = useGT();

  if (!props.hasParent && !props.hasSubProjects) return null;

  return (
    <p className="-mt-2 px-4 pb-3 text-xs text-muted-foreground">
      {props.hasSubProjects
        ? gt`Applies to every thread in ${{ project: props.title }} and its sub-projects.`
        : gt`Applies to every thread in ${{ project: props.title }}.`}
    </p>
  );
}
