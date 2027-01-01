import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { formatCompactRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { ClockIcon, WebhookIcon, ZapIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import type { MessageResolver } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarStatusDot } from "./SidebarProjectFolderHeader";
import { bucketSidebarThreads, rolledUpDot } from "./sidebarView.logic";

const sidebarScheduledTasksAtom = environmentAtomList("sidebar-scheduled-tasks", (environmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

interface ListedTask {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly projectKey: string;
}

const taskKind = (task: ScheduledTask) =>
  task.schedule.type === "webhook" ? "webhook" : "schedule";

const taskFailed = (task: ScheduledTask) =>
  task.lastRunStatus === "failed" || task.blockedByPolicy !== undefined;

/** "in 9h" for an upcoming run; elapsed-time labels only count backwards, so the gap is mirrored. */
function untilLabel(iso: string, nowMs: number, resolve: MessageResolver): string | null {
  const target = Date.parse(iso);

  if (Number.isNaN(target) || target <= nowMs) return null;

  return formatCompactRelativeElapsed(target - nowMs, resolve);
}

/** Loads tasks only while mounted, which is only while the Automations tab shows. */
function useSidebarScheduledTasks(connectedEnvironmentIds: readonly EnvironmentId[]) {
  const results = useAtomValue(
    sidebarScheduledTasksAtom(environmentIdsKey(connectedEnvironmentIds)),
  );

  const tasks = connectedEnvironmentIds.flatMap((environmentId, index) => {
    const result = results[index];
    const data = result ? AsyncResult.getOrElse(result, () => null) : null;

    return (data?.tasks ?? []).map((task): ListedTask => ({
      environmentId,
      task,
      projectKey: `${environmentId}:${task.projectId}`,
    }));
  });

  return { tasks, loading: results.some(AsyncResult.isInitial) };
}

function filterSidebarAutomations(
  tasks: readonly ListedTask[],
  options: {
    readonly scopedProjectKeys: ReadonlySet<string> | null;
    readonly query: string;
  },
): ListedTask[] {
  const query = options.query.trim().toLocaleLowerCase();

  return tasks.filter(
    (entry) =>
      (options.scopedProjectKeys === null || options.scopedProjectKeys.has(entry.projectKey)) &&
      (query === "" ||
        entry.task.title.toLocaleLowerCase().includes(query) ||
        entry.task.prompt.toLocaleLowerCase().includes(query)),
  );
}

function SidebarAutomationsList(props: {
  tasks: readonly ListedTask[];
  loading: boolean;
  projectByKey: ReadonlyMap<string, ProjectFaviconProject>;
  emptyAction: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  // The tick is a UTC "YYYY-MM-DDTHH:mm" string with no zone, which Date.parse would read as local.
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());

  if (props.tasks.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground/60">
        <ZapIcon aria-hidden className="size-4" />
        <span>{props.loading ? gt`Loading automations…` : gt`No automations`}</span>
        {props.loading ? null : props.emptyAction}
      </div>
    );
  }

  const open = (entry: ListedTask) =>
    void navigate({
      to: "/settings/scheduled-tasks",
      search: { environmentId: entry.environmentId, taskId: entry.task.id },
    });

  const sections = bucketSidebarThreads(props.tasks, (entry) => taskKind(entry.task), [
    "schedule",
    "webhook",
  ]).map((bucket) => ({
    key: bucket.key,
    label: bucket.key === "webhook" ? gt`Webhooks` : gt`Schedules`,
    entries: bucket.threads,
  }));

  return (
    <ul data-testid="sidebar-automations" className="flex flex-col gap-px">
      {sections.map((section) => {
        const expanded = !collapsed.has(section.key);
        const anyFailed = section.entries.some((entry) => taskFailed(entry.task));
        const dot = rolledUpDot(anyFailed ? "failed" : null, expanded);

        return (
          <li key={section.key} className="list-none">
            <CollapsibleSectionHeader
              data-sidebar-row={`automations:${section.key}`}
              expanded={expanded}
              onClick={() =>
                setCollapsed((current) => {
                  const next = new Set(current);

                  if (!next.delete(section.key)) next.add(section.key);

                  return next;
                })
              }
              accessory={
                <span className="flex items-center gap-1.5 font-normal tabular-nums">
                  {dot ? <SidebarStatusDot dot={dot} /> : null}
                  {section.entries.length}
                </span>
              }
            >
              {section.label}
            </CollapsibleSectionHeader>
            {expanded ? (
              <ul className="flex flex-col gap-px">
                {section.entries.map((entry) => {
                  const project = props.projectByKey.get(entry.projectKey);
                  const failed = taskFailed(entry.task);
                  const running = entry.task.lastRunStatus === "running";
                  const problem = entry.task.lastRunError ?? entry.task.blockedByPolicy ?? null;

                  const next = entry.task.nextRunAt
                    ? untilLabel(entry.task.nextRunAt, nowMs, messages)
                    : null;

                  const Icon = taskKind(entry.task) === "webhook" ? WebhookIcon : ClockIcon;

                  return (
                    <li key={`${entry.environmentId}:${entry.task.id}`} className="list-none">
                      <SharedTooltipTrigger
                        disabled={!problem}
                        label={problem}
                        side="right"
                        render={
                          <button
                            type="button"
                            data-sidebar-row={`automation:${entry.environmentId}:${entry.task.id}`}
                            data-sidebar-parent={`automations:${section.key}`}
                            data-automation-status={
                              failed ? "failed" : running ? "running" : undefined
                            }
                            onClick={() => open(entry)}
                            className={cn(
                              "flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left text-sm outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              !entry.task.enabled && "text-sidebar-muted-foreground",
                            )}
                          />
                        }
                      >
                        {project ? (
                          <ProjectFavicon project={project} className="size-4 shrink-0" />
                        ) : (
                          <Icon
                            aria-hidden
                            className="size-4 shrink-0 text-sidebar-muted-foreground"
                          />
                        )}
                        <span className="min-w-0 flex-1 truncate">{entry.task.title}</span>
                        {failed ? (
                          <SidebarStatusDot dot="failed" />
                        ) : running ? (
                          <SidebarStatusDot dot="working" />
                        ) : null}
                        <span className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground">
                          {!entry.task.enabled
                            ? gt`Paused`
                            : next
                              ? gt`in ${{ duration: next }}`
                              : null}
                        </span>
                      </SharedTooltipTrigger>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** The Automations tab's list; mounting it is what subscribes to the tasks. */
export function SidebarAutomations(props: {
  connectedEnvironmentIds: readonly EnvironmentId[];
  scopedProjectKeys: ReadonlySet<string> | null;
  query: string;
  projectByKey: ReadonlyMap<string, ProjectFaviconProject>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { tasks, loading } = useSidebarScheduledTasks(props.connectedEnvironmentIds);

  return (
    <SidebarAutomationsList
      tasks={filterSidebarAutomations(tasks, {
        scopedProjectKeys: props.scopedProjectKeys,
        query: props.query,
      })}
      loading={loading}
      projectByKey={props.projectByKey}
      emptyAction={
        <button
          type="button"
          onClick={() => void navigate({ to: "/settings/scheduled-tasks" })}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-2xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
        >
          {gt`Manage scheduled tasks`}
        </button>
      }
    />
  );
}
