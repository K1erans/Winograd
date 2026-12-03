import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { Match, Predicate } from "effect";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowUpDownIcon,
  CalendarCheckIcon,
  Clock3Icon,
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
import { environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SettingsScopeProvider, useSettingsScope } from "../settings/SettingsScopeContext";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import {
  ScheduledRelativeLabel,
  ScheduledTaskEditorDialog,
  type ScheduledTaskTemplateDraft,
  scheduledTaskCreatePermissionsAtom,
  scheduledTasksListAtom,
} from "../settings/ScheduledTasksSettings";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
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
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<Status>("all");
  const [sort, setSort] = useState<Sort>("next-run");
  const [editor, setEditor] = useState<Editor | null>(null);

  const connectedIds = connectedEnvironments.map((entry) => entry.environmentId);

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

  const entries: TaskEntry[] = connectedIds
    .flatMap((environmentId, index) => {
      const data = AsyncResult.getOrElse(queries[index]!, () => null);

      return (data?.tasks ?? []).map((task) => ({ environmentId, task, timeZone: data?.timeZone }));
    })
    .filter(
      ({ task }) =>
        normalizedQuery === "" ||
        task.title.toLowerCase().includes(normalizedQuery) ||
        task.prompt.toLowerCase().includes(normalizedQuery),
    )
    .toSorted((a, b) =>
      sort === "name"
        ? a.task.title.localeCompare(b.task.title)
        : (a.task.nextRunAt ?? "￿").localeCompare(b.task.nextRunAt ?? "￿"),
    );

  const active = status === "paused" ? [] : entries.filter(({ task }) => task.enabled);
  const paused = status === "active" ? [] : entries.filter(({ task }) => !task.enabled);
  const filtering = normalizedQuery !== "" || status !== "all";

  const startTask = (template?: ScheduledTaskTemplateDraft) => {
    if (creationEnvironmentId === undefined) return;

    const next: Editor = { environmentId: creationEnvironmentId, task: null };

    if (template) next.template = template;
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
            <T>Connect an environment to manage scheduled tasks.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  } else if (active.length > 0 || paused.length > 0) {
    body = (
      <div className="flex flex-col gap-6">
        <ScheduledTaskGroup label={gt("Active")} entries={active} onEdit={editTask} />
        <ScheduledTaskGroup label={gt("Paused")} entries={paused} onEdit={editTask} />
      </div>
    );
  } else if (loading) {
    body = <ScheduledTaskListSkeleton />;
  } else if (filtering) {
    body = (
      <p className="py-16 text-center text-sm text-muted-foreground">
        <T>No tasks match your search.</T>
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
              <T>No scheduled tasks yet</T>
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
        <WorkspacePageHeader electron={isElectron} />
        <WorkspaceFrame>
          <ScrollArea className="min-h-0 flex-1" observeContent>
            <WorkspacePageContainer className="gap-8 pt-14">
              <div className="flex flex-col gap-1.5 px-3">
                <h1 className="text-3xl font-semibold tracking-tight">
                  <T>Scheduled tasks</T>
                </h1>
                <p className="text-sm text-muted-foreground">
                  <T>Agents that run on a schedule, or when a webhook arrives.</T>
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 px-3">
                <ToggleGroup
                  variant="pill"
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
                <div className="ms-auto flex items-center gap-1">
                  {tab === "yours" ? (
                    <>
                      {searchOpen ? (
                        <Input
                          autoFocus
                          size="sm"
                          className="w-48"
                          value={query}
                          placeholder={gt("Search tasks")}
                          aria-label={gt("Search tasks")}
                          onChange={(event) => setQuery(event.target.value)}
                          onBlur={() => {
                            if (query === "") setSearchOpen(false);
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== "Escape") return;
                            setQuery("");
                            setSearchOpen(false);
                          }}
                        />
                      ) : (
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          aria-label={gt("Search tasks")}
                          onClick={() => setSearchOpen(true)}
                        >
                          <SearchIcon />
                        </Button>
                      )}
                      <Menu>
                        <MenuTrigger
                          render={
                            <Button
                              size="icon-sm"
                              variant={status === "all" ? "ghost-muted" : "secondary"}
                              aria-label={gt("Filter tasks")}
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
                            <Button
                              size="icon-sm"
                              variant="ghost-muted"
                              aria-label={gt("Sort tasks")}
                            />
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
                    className="ms-2"
                    disabled={!creationEnvironmentId}
                    onClick={() => startTask()}
                  >
                    <PlusIcon />
                    <T>New task</T>
                  </Button>
                </div>
              </div>

              {body}
            </WorkspacePageContainer>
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

function ScheduledTaskGroup(props: {
  label: string;
  entries: ReadonlyArray<TaskEntry>;
  onEdit: (entry: TaskEntry) => void;
}) {
  if (props.entries.length === 0) return null;

  return (
    <section className="flex flex-col gap-1">
      <h2 className="flex items-center gap-2 px-3 pb-1 text-xs font-medium text-muted-foreground">
        {props.label}
        <span className="tabular-nums text-muted-foreground/70">{props.entries.length}</span>
      </h2>
      <ul className="flex flex-col gap-1">
        {props.entries.map((entry) => (
          <ScheduledTaskListItem
            key={`${entry.environmentId}:${entry.task.id}`}
            entry={entry}
            onEdit={() => props.onEdit(entry)}
          />
        ))}
      </ul>
    </section>
  );
}

function ScheduledTaskListItem({ entry, onEdit }: { entry: TaskEntry; onEdit: () => void }) {
  const { environmentId, task, timeZone } = entry;
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [busy, setBusy] = useState(false);
  const isWebhook = task.schedule.type === "webhook";
  const Icon = isWebhook ? WebhookIcon : Clock3Icon;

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
      const message = `${gt('Delete "{title}"?', { title: task.title })}\n${gt("This cannot be undone.")}`;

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
          title: gt("Could not update scheduled task"),
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };

  return (
    <li className="group/task flex items-center gap-3 rounded-xl pe-3 transition-colors hover:bg-accent/50">
      <button
        type="button"
        onClick={onEdit}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-4 rounded-xl p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span
          className={cn(
            "grid size-10 shrink-0 place-items-center rounded-lg bg-muted",
            !task.enabled && "opacity-60",
          )}
        >
          <Icon aria-hidden className="size-5 text-muted-foreground" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "truncate text-sm font-medium",
                !task.enabled && "text-muted-foreground",
              )}
            >
              {task.title}
            </span>
            <ScheduledTaskRunBadge status={task.lastRunStatus} />
          </span>
          <span className="truncate text-sm text-muted-foreground">{task.prompt}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <Clock3Icon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">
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
          </span>
          {task.lastRunError ? (
            <span className="truncate text-xs text-destructive">{task.lastRunError}</span>
          ) : null}
        </span>
      </button>
      <Switch
        checked={task.enabled}
        disabled={busy || !canOperate}
        aria-label={gt("Enable {title}", { title: task.title })}
        onCheckedChange={() => void act("toggle")}
      />
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-sm"
              variant="ghost-muted"
              disabled={busy || !canOperate}
              aria-label={gt("Actions for {title}", { title: task.title })}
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
    </li>
  );
}

function ScheduledTaskTiming({ task }: { task: ScheduledTask }) {
  const gt = useGT();

  if (task.blockedByPolicy !== undefined) return task.blockedByPolicy;

  if (!task.enabled) return gt("Paused");

  if (task.schedule.type === "webhook") return gt("Listening");

  if (!task.nextRunAt) return gt("Not scheduled");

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
        {gt("Failed", { $context: "scheduled task run status" })}
      </Badge>
    );
  }

  if (status === "running") {
    return (
      <Badge variant="info" size="sm">
        {gt("Running", { $context: "scheduled task run status" })}
      </Badge>
    );
  }

  return null;
}

const SKELETON_ROWS = [0, 1, 2] as const;

function ScheduledTaskListSkeleton() {
  const gt = useGT();

  return (
    <div role="status" aria-label={gt("Loading scheduled tasks…")} className="flex flex-col gap-1">
      {SKELETON_ROWS.map((row) => (
        <div key={row} aria-hidden className="flex items-center gap-4 p-3">
          <Skeleton variant="block" className="size-10" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton variant="pill" className="h-4 w-40" />
            <Skeleton variant="pill" className="h-3 w-full max-w-sm" />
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
    <div className="grid gap-1 sm:grid-cols-2">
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
      className="flex cursor-pointer items-start gap-4 rounded-xl p-3 text-left outline-none transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
    >
      <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted">
        <props.Icon className="size-5 text-muted-foreground" />
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="text-sm font-medium">{props.title}</span>
        <span className="line-clamp-2 text-sm text-muted-foreground">{props.prompt}</span>
        <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock3Icon aria-hidden className="size-3.5" />
          {props.schedule}
        </span>
      </span>
    </button>
  );
}
