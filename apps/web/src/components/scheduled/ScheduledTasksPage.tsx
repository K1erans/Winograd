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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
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

  const visible = [
    ...(status === "paused" ? [] : entries.filter(({ task }) => task.enabled)),
    ...(status === "active" ? [] : entries.filter(({ task }) => !task.enabled)),
  ];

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
  } else if (visible.length > 0) {
    body = (
      <ul className="grid gap-3 sm:grid-cols-2">
        {visible.map((entry) => (
          <ScheduledTaskListItem
            key={`${entry.environmentId}:${entry.task.id}`}
            entry={entry}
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
        <WorkspacePageHeader electron={isElectron} className="gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted">
            <Clock3Icon aria-hidden className="size-3.5 text-muted-foreground" />
          </span>
          <h1 className="shrink-0 text-sm font-semibold">
            <T>Scheduled tasks</T>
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
                <InputGroup className="w-52 max-sm:hidden">
                  <InputGroupAddon>
                    <SearchIcon aria-hidden />
                  </InputGroupAddon>
                  <InputGroupInput
                    size="sm"
                    type="text"
                    role="searchbox"
                    value={query}
                    placeholder={gt("Search tasks")}
                    aria-label={gt("Search tasks")}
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
                      <Button size="icon-sm" variant="ghost-muted" aria-label={gt("Sort tasks")} />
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
          {task.lastRunError ? (
            <p className="truncate text-xs text-destructive">{task.lastRunError}</p>
          ) : null}
        </div>
        <Switch
          className="relative z-10 mt-0.5"
          checked={task.enabled}
          disabled={busy || !canOperate}
          aria-label={gt("Enable {title}", { title: task.title })}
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
      </div>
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
