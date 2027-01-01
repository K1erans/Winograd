import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatCompactRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import {
  mostUrgentThreadNotificationDot,
  selectThreadNotifications,
  type ThreadNotificationDot,
  type ThreadNotificationStatus,
} from "@t3tools/client-runtime/state/thread-notifications";
import { useNavigate } from "@tanstack/react-router";
import { type Msg, msg, part, plural, T, useGT, useMessages } from "gt-react";
import { BellIcon, FolderCodeIcon } from "lucide-react";
import { memo } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useMarkThreadVisited } from "../../hooks/useThreadActions";
import { cn } from "../../lib/utils";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { InlineButton } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";

const BADGE_CLASS_NAME: Record<ThreadNotificationDot, string> = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
};

const STATUS_LABELS: Record<ThreadNotificationStatus, string | Msg> = {
  approval: msg({ context: "thread notification status" })`Needs approval`,
  input: msg({ context: "thread notification status" })`Needs input`,
  action: msg({ context: "thread notification status" })`Needs action`,
  request: msg({ context: "thread notification status" })`Guest waiting`,
  limited: msg({ context: "thread notification status" })`Usage limit`,
  failed: msg({ context: "thread notification status" })`Failed`,
  unread: msg({ context: "thread notification status" })`Done`,
};

export const SidebarNotificationsButton = memo(function SidebarNotificationsButton() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const threads = useQuietThreadShells(true);
  const projects = useProjects();
  const delegatedUnderParent = useDelegatedUnderParent();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const markThreadVisited = useMarkThreadVisited();
  const nowIso = `${useNowMinute()}:00Z`;
  const nowMs = Date.parse(nowIso);

  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );

  const entries = selectThreadNotifications(threads, {
    now: nowIso,
    delegatedUnderParent,
    resolveLastVisitedAt: (thread) =>
      resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
  });

  const urgentDot = mostUrgentThreadNotificationDot(entries);

  const markableEntries = entries.filter(
    (entry) => entry.dot === "unread" || entry.dot === "failed",
  );

  const buttonLabel =
    entries.length > 0
      ? gt`${plural(
          { count: entries.length },
          {
            one: part`Notifications (${{ count: entries.length }} thread)`,
            other: part`Notifications (${{ count: entries.length }} threads)`,
          },
        )}`
      : gt`Notifications`;

  const handleMarkAllRead = () => {
    const visitedAt = new Date().toISOString();

    for (const entry of markableEntries) {
      markThreadVisited(scopeThreadRef(entry.thread.environmentId, entry.thread.id), visitedAt);
    }
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <Popover>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  aria-label={buttonLabel}
                  data-sidebar-notifications=""
                  size="icon"
                  type="button"
                />
              }
            />
          }
          label={buttonLabel}
        >
          <BellIcon />
          {urgentDot !== null ? (
            <span
              aria-hidden
              data-notification-dot={urgentDot}
              className={cn(
                "absolute right-1 top-1 size-2 rounded-full ring-2 ring-sidebar",
                BADGE_CLASS_NAME[urgentDot],
              )}
            />
          ) : null}
        </SharedTooltipTrigger>
        <PopoverPopup
          side="top"
          align="end"
          collisionAvoidance={{ align: "shift" }}
          padding="compact"
          width="sm"
        >
          <div className="flex items-center justify-between gap-2 pb-2">
            <div className="flex items-center gap-2">
              <PopoverTitle>
                <T>Notifications</T>
              </PopoverTitle>
              {entries.length > 0 ? (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
                  {entries.length}
                </span>
              ) : null}
            </div>
            {markableEntries.length > 0 ? (
              <InlineButton tone="muted" onClick={handleMarkAllRead}>
                <T>Mark read</T>
              </InlineButton>
            ) : null}
          </div>
          {entries.length === 0 ? (
            <div className="flex flex-col items-center gap-1 py-6 text-center">
              <BellIcon className="size-4 text-muted-foreground" aria-hidden />
              <p className="text-xs font-medium text-foreground">
                <T>All caught up</T>
              </p>
              <p className="text-xs text-muted-foreground">
                <T>Threads that need input, fail, or finish will appear here.</T>
              </p>
            </div>
          ) : (
            <ul
              aria-label={gt`Thread notifications`}
              className="-mx-1 flex max-h-72 flex-col gap-0.5 overflow-y-auto px-1"
            >
              {entries.map((entry) => {
                const threadRef = scopeThreadRef(entry.thread.environmentId, entry.thread.id);

                const project = projectByKey.get(
                  `${entry.thread.environmentId}:${entry.thread.projectId}`,
                );

                const elapsedMs = Math.max(0, nowMs - entry.activityMs);

                const timeLabel =
                  entry.activityMs > 0 && !Number.isNaN(elapsedMs)
                    ? formatCompactRelativeElapsed(elapsedMs, m)
                    : null;

                const statusLabel = m(STATUS_LABELS[entry.status]);

                return (
                  <li key={scopedThreadKey(threadRef)}>
                    <PopoverClose
                      render={
                        <button
                          type="button"
                          onClick={() => {
                            if (isMobile) setOpenMobile(false);
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: buildThreadRouteParams(threadRef),
                            });
                          }}
                          className="flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        />
                      }
                    >
                      <span className="relative flex size-6 shrink-0 items-center justify-center">
                        {project ? (
                          <ProjectFavicon project={project} className="size-4" />
                        ) : (
                          <FolderCodeIcon className="size-4 text-muted-foreground" aria-hidden />
                        )}
                        <span
                          aria-hidden
                          className={cn(
                            "absolute right-0 bottom-0 size-2 rounded-full ring-2 ring-popover",
                            BADGE_CLASS_NAME[entry.dot],
                          )}
                        />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium text-foreground">
                          {entry.thread.title}
                        </span>
                        <span className="block truncate text-2xs text-muted-foreground">
                          {project
                            ? gt`${{ status: statusLabel }} · ${{ project: project.title }}`
                            : statusLabel}
                        </span>
                      </span>
                      {timeLabel ? (
                        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                          {timeLabel}
                        </span>
                      ) : null}
                    </PopoverClose>
                  </li>
                );
              })}
            </ul>
          )}
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});
