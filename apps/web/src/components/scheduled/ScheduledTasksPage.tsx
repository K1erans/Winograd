import { useAtomValue } from "@effect/atom-react";
import {
  matchesScheduledTaskProjectFilter,
  scheduledTaskProjectKey,
  scheduledTaskProjectsLabel,
} from "@t3tools/client-runtime/scheduled-task-projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { scheduledTaskProjectIds, type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, T, useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowUpDownIcon,
  CalendarCheckIcon,
  ChevronDownIcon,
  Clock3Icon,
  FolderIcon,
  ListFilterIcon,
  MoreHorizontalIcon,
  PackageIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SunriseIcon,
  Trash2Icon,
  WebhookIcon,
} from "lucide-react";
import { type ComponentType, type ReactNode, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SettingsScopeProvider, useSettingsScope } from "../settings/SettingsScopeContext";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { ScheduledRelativeLabel } from "../settings/ScheduledRelativeLabel";
import {
  ScheduledTaskEditorDialog,
  type ScheduledTaskTemplateDraft,
  scheduledTaskCreatePermissionsAtom,
  scheduledTasksListAtom,
} from "../settings/ScheduledTasksSettings";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { WorkspaceFrame } from "../WorkspaceFrame";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

const WEEKDAYS = new Set([1, 2, 3, 4, 5]);

const TEMPLATES = [
  {
    id: "daily-summary",
    Icon: SunriseIcon,
    title: msg("Daily summary"),
    prompt: msg(
      "Summarize what changed in this project since yesterday: merged pull requests, new commits, and anything that failed CI.",
    ),
    timeOfDay: "09:00",
    weekdays: WEEKDAYS,
  },
  {
    id: "review-sweep",
    Icon: PullRequestGlyph.pullRequest,
    title: msg("Pull request sweep"),
    prompt: msg(
      "Go through the open pull requests in this project and write a short note on what each one still needs before it can merge.",
    ),
    timeOfDay: "10:00",
    weekdays: WEEKDAYS,
  },
  {
    id: "dependency-check",
    Icon: PackageIcon,
    title: msg("Dependency check"),
    prompt: msg(
      "Check this project for outdated dependencies, update the ones that are safe to update, and report anything that breaks.",
    ),
    timeOfDay: "09:00",
    weekdays: new Set([1]),
  },
  {
    id: "weekly-review",
    Icon: CalendarCheckIcon,
    title: msg("Weekly review"),
    prompt: msg("Write a summary of what happened in this project this week."),
    timeOfDay: "16:00",
    weekdays: new Set([5]),
  },
] as const;

const STATUSES = ["all", "active", "paused"] as const;

type Status = (typeof STATUSES)[number];

const SORTS = ["next-run", "name"] as const;

type Sort = (typeof SORTS)[number];

type Tab = "yours" | "templates";

type Editor = {
  environmentId: EnvironmentId;
  task: ScheduledTask | null;
  template?: ScheduledTaskTemplateDraft;
};

type TaskEntry = {
  environmentId: EnvironmentId;
  task: ScheduledTask;
  timeZone: string | undefined;
};

/** Every scheduled task across connected environments, with templates to start new ones. */
export function ScheduledTasksPage() {
  return (
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <ScheduledTasksPageContent />
    </SettingsScopeProvider>
  );
}

function ScheduledTasksPageContent() {
  const gt = useGT();
  const { environments, connectedEnvironments, environment } = useSettingsScope();
  const [tab, setTab] = useState<Tab>("yours");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<Status>("all");
  const [sort, setSort] = useState<Sort>("next-run");
  const [selectedProjectKeys, setSelectedProjectKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [projectFilterQuery, setProjectFilterQuery] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);

  const connectedIds = connectedEnvironments.map((entry) => entry.environmentId);
  const connectedIdSet = new Set(connectedIds);
  const environmentLabels = new Map(
    connectedEnvironments.map((entry) => [entry.environmentId, entry.label] as const),
  );
  const allProjects = useProjects();

  const queries = useAtomValue(scheduledTasksListAtom(environmentIdsKey(connectedIds)));

  const createPermissions = useAtomValue(
    scheduledTaskCreatePermissionsAtom(environmentIdsKey(connectedIds)),
  );

  const permitted = connectedEnvironments.filter((_entry, index) => createPermissions[index]);

  const creationEnvironmentId = (
    permitted.find((entry) => entry.environmentId === environment?.environmentId) ?? permitted[0]
  )?.environmentId;

  const loading = queries.some((result) => AsyncResult.isInitial(result));
  const normalizedQuery = query.trim().toLowerCase();

  const allEntries: TaskEntry[] = connectedIds.flatMap((environmentId, index) => {
    const data = AsyncResult.getOrElse(queries[index]!, () => null);

    return (data?.tasks ?? []).map((task) => ({ environmentId, task, timeZone: data?.timeZone }));
  });

  const referencedProjectKeys = new Set(
    allEntries.flatMap(({ environmentId, task }) =>
      scheduledTaskProjectIds(task).map((projectId) =>
        scheduledTaskProjectKey(environmentId, projectId),
      ),
    ),
  );

  const connectedProjects = allProjects
    .filter(
      (project) =>
        connectedIdSet.has(project.environmentId) &&
        (project.archivedAt == null ||
          selectedProjectKeys.has(scheduledTaskProjectKey(project.environmentId, project.id)) ||
          referencedProjectKeys.has(scheduledTaskProjectKey(project.environmentId, project.id))),
    )
    .toSorted(
      (left, right) =>
        Number(right.pinnedAt != null) - Number(left.pinnedAt != null) ||
        left.title.localeCompare(right.title),
    );

  const projectsByEnvironment = new Map<
    EnvironmentId,
    Map<ProjectId, { readonly title: string }>
  >();
  for (const project of allProjects) {
    let map = projectsByEnvironment.get(project.environmentId);
    if (!map) {
      map = new Map();
      projectsByEnvironment.set(project.environmentId, map);
    }
    map.set(project.id, project);
  }

  const activeSelectedKeys = new Set(
    [...selectedProjectKeys].filter((key) =>
      connectedProjects.some(
        (project) => scheduledTaskProjectKey(project.environmentId, project.id) === key,
      ),
    ),
  );

  const normalizedProjectFilterQuery = projectFilterQuery.trim().toLowerCase();
  const visibleFilterProjects =
    normalizedProjectFilterQuery === ""
      ? connectedProjects
      : connectedProjects.filter(
          (project) =>
            project.title.toLowerCase().includes(normalizedProjectFilterQuery) ||
            project.workspaceRoot.toLowerCase().includes(normalizedProjectFilterQuery),
        );

  let selectedProjectsLabel = gt`Projects`;
  if (activeSelectedKeys.size === 1) {
    const onlyKey = [...activeSelectedKeys][0]!;
    const onlyProject = connectedProjects.find(
      (project) => scheduledTaskProjectKey(project.environmentId, project.id) === onlyKey,
    );
    selectedProjectsLabel =
      onlyProject?.title ??
      gt`${plural(
        { count: activeSelectedKeys.size },
        {
          one: part`${{ count: activeSelectedKeys.size }} project`,
          other: part`${{ count: activeSelectedKeys.size }} projects`,
        },
      )}`;
  } else if (activeSelectedKeys.size > 1) {
    selectedProjectsLabel = gt`${plural(
      { count: activeSelectedKeys.size },
      {
        one: part`${{ count: activeSelectedKeys.size }} project`,
        other: part`${{ count: activeSelectedKeys.size }} projects`,
      },
    )}`;
  }

  const toggleProjectFilter = (key: string) => {
    setSelectedProjectKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const entries: TaskEntry[] = allEntries
    .filter(
      ({ environmentId, task }) =>
        matchesScheduledTaskProjectFilter(task, environmentId, activeSelectedKeys) &&
        (normalizedQuery === "" ||
          task.title.toLowerCase().includes(normalizedQuery) ||
          task.prompt.toLowerCase().includes(normalizedQuery)),
    )
    .toSorted((a, b) =>
      sort === "name"
        ? a.task.title.localeCompare(b.task.title)
        : (a.task.nextRunAt ?? "￿").localeCompare(b.task.nextRunAt ?? "￿"),
    );

  const visible = [
    ...(status === "paused" ? [] : entries.filter(({ task }) => task.enabled)),
    ...(status === "active" ? [] : entries.filter(({ task }) => !task.enabled)),
  ];

  const filtering = normalizedQuery !== "" || status !== "all" || activeSelectedKeys.size > 0;

  const startTask = (template?: ScheduledTaskTemplateDraft) => {
    if (creationEnvironmentId === undefined) return;

    const selectedByEnv = new Map<EnvironmentId, ProjectId[]>();
    for (const project of connectedProjects) {
      if (!activeSelectedKeys.has(scheduledTaskProjectKey(project.environmentId, project.id)))
        continue;
      const list = selectedByEnv.get(project.environmentId) ?? [];
      list.push(project.id);
      selectedByEnv.set(project.environmentId, list);
    }

    const permittedTarget =
      (selectedByEnv.has(creationEnvironmentId)
        ? creationEnvironmentId
        : permitted.find((entry) => selectedByEnv.has(entry.environmentId))?.environmentId) ??
      creationEnvironmentId;
    const prefilledProjectIds = selectedByEnv.get(permittedTarget);
    const mergedTemplate: ScheduledTaskTemplateDraft | undefined =
      template || (prefilledProjectIds && prefilledProjectIds.length > 0)
        ? {
            ...template,
            ...(prefilledProjectIds && prefilledProjectIds.length > 0
              ? { projectIds: prefilledProjectIds }
              : {}),
          }
        : undefined;

    const next: Editor = { environmentId: permittedTarget, task: null };

    if (mergedTemplate) next.template = mergedTemplate;
    setEditor(next);
  };

  const editTask = ({ environmentId, task }: TaskEntry) => setEditor({ environmentId, task });

  const templates = <ScheduledTaskTemplates disabled={!creationEnvironmentId} onPick={startTask} />;

  let body: ReactNode;

  if (tab === "templates") {
    body = templates;
  } else if (environments.length === 0) {
    body = (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Clock3Icon />
          </EmptyMedia>
          <EmptyTitle>
            <T>No environments available</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Connect an environment to manage schedules.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  } else if (visible.length > 0) {
    body = (
      <ul className="grid gap-3 sm:grid-cols-2">
        {visible.map((entry) => (
          <ScheduledTaskListItem
            key={`${entry.environmentId}:${entry.task.id}`}
            entry={entry}
            projectsById={projectsByEnvironment.get(entry.environmentId) ?? new Map()}
            onEdit={() => editTask(entry)}
          />
        ))}
      </ul>
    );
  } else if (loading) {
    body = <ScheduledTaskListSkeleton />;
  } else if (filtering) {
    body = (
      <p className="py-16 text-center text-sm text-muted-foreground">
        <T>No schedules match your filter.</T>
      </p>
    );
  } else {
    body = (
      <>
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Clock3Icon />
            </EmptyMedia>
            <EmptyTitle>
              <T>No schedules yet</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Start from a template below, or set one up yourself.</T>
            </EmptyDescription>
          </EmptyHeader>
          <Button variant="secondary" disabled={!creationEnvironmentId} onClick={() => startTask()}>
            <T>Set up manually</T>
          </Button>
        </Empty>
        <div className="flex flex-col gap-3">
          <h2 className="px-3 text-xs font-medium text-muted-foreground">
            <T>Start from a template</T>
          </h2>
          {templates}
        </div>
      </>
    );
  }

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        <WorkspacePageHeader electron={isElectron} className="gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted">
            <Clock3Icon aria-hidden className="size-3.5 text-muted-foreground" />
          </span>
          <h1 className="shrink-0 text-sm font-semibold">
            <T>Schedules</T>
          </h1>
          <ToggleGroup
            variant="pill"
            size="sm"
            className="ms-2"
            value={[tab]}
            onValueChange={(value) => {
              const next = value[0];

              if (next === "yours" || next === "templates") setTab(next);
            }}
          >
            <ToggleGroupItem value="yours">
              <T>Yours</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="templates">
              <T>Templates</T>
            </ToggleGroupItem>
          </ToggleGroup>
          <div className="ms-auto flex min-w-0 items-center gap-1">
            {tab === "yours" ? (
              <>
                {connectedProjects.length > 0 ? (
                  <Menu
                    onOpenChange={(open) => {
                      if (!open) setProjectFilterQuery("");
                    }}
                  >
                    <MenuTrigger
                      render={
                        <Button
                          size="sm"
                          variant={activeSelectedKeys.size === 0 ? "ghost-muted" : "secondary"}
                          aria-label={gt`Filter by projects`}
                          data-testid="schedules-project-filter"
                        />
                      }
                    >
                      <FolderIcon />
                      <span className="max-w-36 truncate">{selectedProjectsLabel}</span>
                      <ChevronDownIcon />
                    </MenuTrigger>
                    <MenuPopup align="end" className="w-72">
                      {connectedProjects.length > 6 ? (
                        <MenuSearchInput
                          placeholder={gt`Search projects`}
                          aria-label={gt`Search projects`}
                          value={projectFilterQuery}
                          onChange={(event) => setProjectFilterQuery(event.target.value)}
                        />
                      ) : null}
                      {activeSelectedKeys.size > 0 ? (
                        <>
                          <MenuItem onClick={() => setSelectedProjectKeys(new Set())}>
                            <T>All projects</T>
                          </MenuItem>
                          <MenuSeparator />
                        </>
                      ) : null}
                      {visibleFilterProjects.length === 0 ? (
                        <p className="px-2 py-3 text-center text-xs text-muted-foreground">
                          <T>No matching projects.</T>
                        </p>
                      ) : (
                        visibleFilterProjects.map((project) => {
                          const key = scheduledTaskProjectKey(project.environmentId, project.id);
                          const showEnv = connectedEnvironments.length > 1;
                          return (
                            <MenuCheckboxItem
                              key={key}
                              checked={activeSelectedKeys.has(key)}
                              closeOnClick={false}
                              onCheckedChange={() => toggleProjectFilter(key)}
                            >
                              <span className="block truncate" dir={textDirection(project.title)}>
                                {project.title}
                              </span>
                              {showEnv ? (
                                <span className="block truncate text-xs text-muted-foreground">
                                  {environmentLabels.get(project.environmentId)}
                                </span>
                              ) : null}
                            </MenuCheckboxItem>
                          );
                        })
                      )}
                    </MenuPopup>
                  </Menu>
                ) : null}
                <InputGroup className="w-52 max-sm:hidden">
                  <InputGroupAddon>
                    <SearchIcon aria-hidden />
                  </InputGroupAddon>
                  <InputGroupInput
                    size="sm"
                    type="text"
                    role="searchbox"
                    value={query}
                    placeholder={gt`Search schedules`}
                    aria-label={gt`Search schedules`}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setQuery("");
                    }}
                  />
                </InputGroup>
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-sm"
                        variant={status === "all" ? "ghost-muted" : "secondary"}
                        aria-label={gt`Filter tasks`}
                      />
                    }
                  >
                    <ListFilterIcon />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuGroupLabel>
                      <T>Show</T>
                    </MenuGroupLabel>
                    <MenuRadioGroup
                      value={status}
                      onValueChange={(value) =>
                        setStatus(STATUSES.find((entry) => entry === value) ?? "all")
                      }
                    >
                      <MenuRadioItem value="all">
                        <T>All tasks</T>
                      </MenuRadioItem>
                      <MenuRadioItem value="active">
                        <T>Active</T>
                      </MenuRadioItem>
                      <MenuRadioItem value="paused">
                        <T>Paused</T>
                      </MenuRadioItem>
                    </MenuRadioGroup>
                  </MenuPopup>
                </Menu>
                <Menu>
                  <MenuTrigger
                    render={
                      <Button size="icon-sm" variant="ghost-muted" aria-label={gt`Sort tasks`} />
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
                      onValueChange={(value) =>
                        setSort(SORTS.find((entry) => entry === value) ?? "next-run")
                      }
                    >
                      <MenuRadioItem value="next-run">
                        <T>Next run</T>
                      </MenuRadioItem>
                      <MenuRadioItem value="name">
                        <T>Name</T>
                      </MenuRadioItem>
                    </MenuRadioGroup>
                  </MenuPopup>
                </Menu>
              </>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              className="ms-1"
              disabled={!creationEnvironmentId}
              onClick={() => startTask()}
            >
              <PlusIcon />
              <T>New task</T>
            </Button>
          </div>
        </WorkspacePageHeader>
        <WorkspaceFrame>
          <ScrollArea className="min-h-0 flex-1" observeContent>
            <WorkspacePageContainer className="gap-8 pt-8">{body}</WorkspacePageContainer>
          </ScrollArea>
        </WorkspaceFrame>
      </div>
      {editor ? (
        <ScheduledTaskEditorDialog
          key={`${editor.environmentId}:${editor.task?.id ?? "new"}`}
          initialEnvironmentId={editor.environmentId}
          task={editor.task}
          template={editor.template}
          onClose={() => setEditor(null)}
        />
      ) : null}
    </SidebarInset>
  );
}

function ScheduledTaskListItem({
  entry,
  projectsById,
  onEdit,
}: {
  entry: TaskEntry;
  projectsById: ReadonlyMap<ProjectId, { readonly title: string }>;
  onEdit: () => void;
}) {
  const { environmentId, task, timeZone } = entry;
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [busy, setBusy] = useState(false);
  const isWebhook = task.schedule.type === "webhook";
  const Icon = isWebhook ? WebhookIcon : Clock3Icon;
  const targetProjectIds = scheduledTaskProjectIds(task);
  const projectsLabel = scheduledTaskProjectsLabel(targetProjectIds, projectsById, messages);

  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );

  const toggle = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
  });

  const run = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run now",
  });

  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
  });

  const act = async (action: "toggle" | "run" | "delete") => {
    if (busy || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;

    if (action === "delete") {
      const message = `${gt`Delete "${{ title: task.title }}"?`}\n${gt`This cannot be undone.`}`;

      const confirmed =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);

      if (!confirmed) return;
    }

    setBusy(true);

    const result = await Match.value(action).pipe(
      Match.when("toggle", () =>
        toggle({ environmentId, input: { id: task.id, enabled: !task.enabled } }),
      ),
      Match.when("run", () => run({ environmentId, input: { id: task.id } })),
      Match.when("delete", () => remove({ environmentId, input: { id: task.id } })),
      Match.exhaustive,
    );

    setBusy(false);

    if (Predicate.isTagged(result, "Failure") && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update scheduled task`,
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };

  return (
    <li
      className={cn(
        "relative flex flex-col rounded-xl border bg-card text-card-foreground shadow-xs/5 transition-colors hover:border-foreground/20 has-[[data-card-open]:focus-visible]:ring-2 has-[[data-card-open]:focus-visible]:ring-inset has-[[data-card-open]:focus-visible]:ring-ring",
        !task.enabled && "bg-transparent",
      )}
    >
      <div className="flex items-start gap-3 p-4">
        <span
          className={cn(
            "grid size-9 shrink-0 place-items-center rounded-lg border bg-background",
            !task.enabled && "opacity-60",
          )}
        >
          <Icon aria-hidden className="size-4 text-muted-foreground" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              data-card-open=""
              onClick={onEdit}
              className={cn(
                "min-w-0 cursor-pointer truncate text-left text-sm font-semibold outline-none after:absolute after:inset-0 after:rounded-xl",
                !task.enabled && "text-muted-foreground",
              )}
            >
              {task.title}
            </button>
            <ScheduledTaskRunBadge status={task.lastRunStatus} />
          </div>
          <p className="line-clamp-2 text-sm text-muted-foreground">{task.prompt}</p>
          {projectsLabel ? (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              <Badge variant="outline" size="sm">
                <FolderIcon className="size-3" />
                <span className="max-w-52 truncate">{projectsLabel}</span>
              </Badge>
            </div>
          ) : null}
          {task.lastRunError ? (
            <p className="truncate text-xs text-destructive">{task.lastRunError}</p>
          ) : null}
        </div>
        <Switch
          className="relative z-10 mt-0.5"
          checked={task.enabled}
          disabled={busy || !canOperate}
          aria-label={gt`Enable ${{ title: task.title }}`}
          onCheckedChange={() => void act("toggle")}
        />
      </div>
      <div className="mt-auto flex items-center gap-2 border-t px-4 py-2 text-xs text-muted-foreground">
        <Clock3Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {scheduleLabel(
            task.schedule,
            timestampFormat,
            timeZone,
            task.nextRunAt,
            messages,
            locale,
          )}
          {" · "}
          <ScheduledTaskTiming task={task} />
        </span>
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                className="relative z-10 -me-1.5"
                disabled={busy || !canOperate}
                aria-label={gt`Actions for ${{ title: task.title }}`}
              />
            }
          >
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={onEdit}>
              <PencilIcon />
              <T>Edit</T>
            </MenuItem>
            {isWebhook ? null : (
              <MenuItem onClick={() => void act("run")}>
                <PlayIcon />
                <T>Run now</T>
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem onClick={() => void act("delete")}>
              <Trash2Icon />
              <T context="verb, delete the scheduled task">Delete</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </li>
  );
}

function ScheduledTaskTiming({ task }: { task: ScheduledTask }) {
  const gt = useGT();

  if (task.blockedByPolicy !== undefined) return task.blockedByPolicy;

  if (!task.enabled) return gt`Paused`;

  if (task.schedule.type === "webhook") return gt`Listening`;

  if (!task.nextRunAt) return gt`Not scheduled`;

  return (
    <T>
      Next run <ScheduledRelativeLabel value={task.nextRunAt} />
    </T>
  );
}

function ScheduledTaskRunBadge({ status }: { status: ScheduledTask["lastRunStatus"] }) {
  const gt = useGT();

  if (status === "failed") {
    return (
      <Badge variant="error" size="sm">
        {gt({ context: "scheduled task run status" })`Failed`}
      </Badge>
    );
  }

  if (status === "running") {
    return (
      <Badge variant="info" size="sm">
        {gt({ context: "scheduled task run status" })`Running`}
      </Badge>
    );
  }

  return null;
}

const SKELETON_ROWS = [0, 1, 2] as const;

function ScheduledTaskListSkeleton() {
  const gt = useGT();

  return (
    <div role="status" aria-label={gt`Loading scheduled tasks…`} className="flex flex-col gap-1">
      {SKELETON_ROWS.map((row) => (
        <div key={row} aria-hidden className="flex items-center gap-4 p-3">
          <Skeleton shape="block" className="size-10" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton shape="pill" className="h-4 w-40" />
            <Skeleton shape="pill" className="h-3 w-full max-w-sm" />
          </div>
        </div>
      ))}
    </div>
  );
}

function ScheduledTaskTemplates(props: {
  disabled: boolean;
  onPick: (template: ScheduledTaskTemplateDraft) => void;
}) {
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {TEMPLATES.map((template) => (
        <ScheduledTaskTemplateCard
          key={template.id}
          Icon={template.Icon}
          title={messages(template.title)}
          prompt={messages(template.prompt)}
          schedule={scheduleLabel(
            { type: "fixed_time", timeOfDay: template.timeOfDay, weekdays: [...template.weekdays] },
            timestampFormat,
            undefined,
            null,
            messages,
            locale,
          )}
          disabled={props.disabled}
          onPick={() =>
            props.onPick({
              title: messages(template.title),
              prompt: messages(template.prompt),
              timeOfDay: template.timeOfDay,
              weekdays: template.weekdays,
            })
          }
        />
      ))}
    </div>
  );
}

function ScheduledTaskTemplateCard(props: {
  Icon: ComponentType<{ className?: string }>;
  title: string;
  prompt: string;
  schedule: string;
  disabled: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onPick}
      className="group/template flex cursor-pointer flex-col rounded-xl border border-dashed text-left outline-none transition-colors hover:border-solid hover:border-foreground/20 hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
    >
      <span className="flex items-start gap-3 p-4">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg border bg-background">
          <props.Icon className="size-4 text-muted-foreground" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-sm font-semibold">{props.title}</span>
          <span className="line-clamp-2 text-sm text-muted-foreground">{props.prompt}</span>
        </span>
        <PlusIcon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/template:opacity-100"
        />
      </span>
      <span className="mt-auto flex items-center gap-2 border-t border-dashed px-4 py-2.5 text-xs text-muted-foreground group-hover/template:border-solid">
        <Clock3Icon aria-hidden className="size-3.5" />
        {props.schedule}
      </span>
    </button>
  );
}
