import { Link } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_PROJECT_THREAD_KIND_FILTER,
  ProjectThreadKindFilter,
  threadKind,
  threadMatchesKindFilter,
} from "@t3tools/client-runtime/state/thread-kind";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { MessageSquareIcon } from "lucide-react";
import { useId, useState } from "react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import type { familyThreads } from "./projectFamily.logic";
import type { ProjectWorkspace } from "./projectsPage.logic";
import { ProjectWorkspaceMenu } from "./ProjectWorkspaceMenu";
import {
  useProjectIncludeSubProjects,
  useProjectThreadKindFilter,
} from "./projectThreadKindFilter";
import { ThreadKindIcon } from "./ThreadKindIcon";

const isKindFilter = Schema.is(ProjectThreadKindFilter);

export function ProjectThreadList(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threads: ReturnType<typeof familyThreads<EnvironmentThreadShell>>;
  readonly workspaces?: ReadonlyArray<ProjectWorkspace>;
  readonly hasSubProjects?: boolean;
  readonly isChat: boolean;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const includeSwitchId = useId();
  const [filter, setFilter] = useProjectThreadKindFilter(props.environmentId, props.projectId);

  const [includeSubProjects, setIncludeSubProjects] = useProjectIncludeSubProjects(
    props.environmentId,
    props.projectId,
  );

  const [workspaceKey, setWorkspaceKey] = useState("");
  const workspaces = props.workspaces ?? [];
  const labels = new Map(workspaces.map((workspace) => [workspace.key, workspace.label]));
  const selected = workspaces.length > 1 && labels.has(workspaceKey) ? workspaceKey : "";
  const activeFilter = props.isChat ? DEFAULT_PROJECT_THREAD_KIND_FILTER : filter;

  const scoped = props.threads.filter(
    (row) =>
      (includeSubProjects || row.path === null) && (!selected || row.workspaceKey === selected),
  );

  const rows = scoped.flatMap((row) => {
    const kind = threadKind({ hasChangedFiles: row.thread.hasChangedFiles, isChat: props.isChat });

    return threadMatchesKindFilter(kind, activeFilter) ? [{ ...row, kind }] : [];
  });

  return (
    <section aria-labelledby="project-threads-heading" className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
        <h2 id="project-threads-heading" className="px-1 text-sm font-medium text-muted-foreground">
          <T>Threads</T>
        </h2>
        {workspaces.length > 1 ? (
          <ProjectWorkspaceMenu
            workspaces={workspaces}
            value={selected}
            onChange={setWorkspaceKey}
            filter
          />
        ) : null}
        {props.threads.length > 0 && !props.isChat ? (
          <div className="ms-auto flex flex-wrap items-center gap-3">
            {props.hasSubProjects ? (
              <Label htmlFor={includeSwitchId}>
                <Switch
                  id={includeSwitchId}
                  size="sm"
                  checked={includeSubProjects}
                  onCheckedChange={(checked) => setIncludeSubProjects(checked)}
                />
                <T>Include sub-projects</T>
              </Label>
            ) : null}
            <ToggleGroup
              aria-label={gt`Filter threads by kind`}
              value={[filter]}
              onValueChange={(value) => {
                const next = value[0];

                if (isKindFilter(next)) setFilter(next);
              }}
            >
              <Toggle value="all">
                {gt({ context: "project threads filter, every kind" })`All`}
              </Toggle>
              <Toggle value="work">
                {gt({ context: "project threads filter, threads that changed files" })`Work`}
              </Toggle>
              <Toggle value="discussion">
                {gt({ context: "project threads filter, threads without changes" })`Discussion`}
              </Toggle>
            </ToggleGroup>
          </div>
        ) : null}
      </div>
      {props.threads.length === 0 ? (
        <p className="px-1 text-sm text-muted-foreground">
          <T>No threads in this project yet.</T>
        </p>
      ) : rows.length === 0 ? (
        <div className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
          <span>
            <T>No threads match this filter.</T>
          </span>
          <Button
            size="sm"
            variant="link"
            onClick={() => {
              setFilter("all");
              setWorkspaceKey("");

              if (props.hasSubProjects) setIncludeSubProjects(true);
            }}
          >
            <T>Show all</T>
          </Button>
        </div>
      ) : (
        <ul className="flex flex-col divide-y rounded-xl border">
          {rows.map(({ thread, kind, path, workspaceKey }) => (
            <li key={scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}>
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id))}
                className="flex items-center gap-3 px-4 py-3 hover:bg-accent/50"
              >
                {kind === null ? (
                  <MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <ThreadKindIcon kind={kind} />
                )}
                <span className="min-w-0 flex-1 truncate text-sm">
                  {thread.title || gt`Untitled thread`}
                </span>
                {path === null ? null : (
                  <span
                    data-testid="project-thread-path"
                    className="max-w-48 shrink truncate text-xs text-muted-foreground"
                  >
                    {path}
                  </span>
                )}
                {workspaces.length > 1 && !selected ? (
                  <span className="max-w-[36%] truncate text-xs text-muted-foreground">
                    {labels.get(workspaceKey)}
                  </span>
                ) : null}
                <span className="shrink-0 text-xs text-muted-foreground">
                  {formatRelativeTimeLabel(thread.updatedAt, messages, props.nowMs)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
