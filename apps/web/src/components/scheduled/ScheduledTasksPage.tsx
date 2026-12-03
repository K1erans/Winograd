import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ScheduledTask } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowUpDownIcon,
  CalendarCheckIcon,
  Clock3Icon,
  ListFilterIcon,
  PackageIcon,
  PlusIcon,
  SearchIcon,
  SunriseIcon,
} from "lucide-react";
import { type ComponentType, useState } from "react";

import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { SettingsScopeProvider, useSettingsScope } from "../settings/SettingsScopeContext";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import {
  ScheduledTaskEditorDialog,
  ScheduledTaskRow,
  ScheduledTaskRowsSkeleton,
  type ScheduledTaskTemplateDraft,
  scheduledTaskCreatePermissionsAtom,
  scheduledTasksListAtom,
} from "../settings/ScheduledTasksSettings";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../ui/menu";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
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

type Tab = "yours" | "templates";

const STATUSES = ["all", "active", "paused"] as const;

type Status = (typeof STATUSES)[number];

const SORTS = ["next-run", "name"] as const;

type Sort = (typeof SORTS)[number];

type Editor = {
  environmentId: EnvironmentId;
  task: ScheduledTask | null;
  template?: ScheduledTaskTemplateDraft;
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

  const rows = connectedIds
    .flatMap((environmentId, index) => {
      const data = AsyncResult.getOrElse(queries[index]!, () => null);

      return (data?.tasks ?? []).map((task) => ({ environmentId, task, timeZone: data?.timeZone }));
    })
    .filter(({ task }) => status === "all" || task.enabled === (status === "active"))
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

  const filtering = normalizedQuery !== "" || status !== "all";

  const startTask = (template?: ScheduledTaskTemplateDraft) => {
    if (creationEnvironmentId === undefined) return;

    const next: Editor = { environmentId: creationEnvironmentId, task: null };

    if (template) next.template = template;
    setEditor(next);
  };

  const templates = <ScheduledTaskTemplates disabled={!creationEnvironmentId} onPick={startTask} />;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        <WorkspacePageHeader electron={isElectron} />
        <WorkspaceFrame>
          <ScrollArea className="min-h-0 flex-1" observeContent>
            <WorkspacePageContainer width="wide" className="gap-8 pt-12">
              <h1 className="text-3xl font-semibold tracking-tight">
                <T>Scheduled tasks</T>
              </h1>

              <div className="flex flex-wrap items-center gap-2">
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
                          onKeyDown={(event) => {
                            if (event.key !== "Escape") return;
                            setQuery("");
                            setSearchOpen(false);
                          }}
                        />
                      ) : (
                        <Button
                          size="icon-sm"
                          variant="ghost"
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
                              variant={status === "all" ? "ghost" : "secondary"}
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
                            <Button size="icon-sm" variant="ghost" aria-label={gt("Sort tasks")} />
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
                    className="ms-2"
                    disabled={!creationEnvironmentId}
                    onClick={() => startTask()}
                  >
                    <PlusIcon />
                    <T>New task</T>
                  </Button>
                </div>
              </div>

              {tab === "templates" ? (
                templates
              ) : environments.length === 0 ? (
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
              ) : rows.length > 0 ? (
                <div className="divide-y divide-border/50 overflow-hidden rounded-xl border bg-card">
                  {rows.map(({ environmentId, task, timeZone }) => (
                    <ScheduledTaskRow
                      key={`${environmentId}:${task.id}`}
                      environmentId={environmentId}
                      task={task}
                      timeZone={timeZone}
                      onEdit={() => setEditor({ environmentId, task })}
                    />
                  ))}
                </div>
              ) : loading ? (
                <div className="overflow-hidden rounded-xl border bg-card">
                  <ScheduledTaskRowsSkeleton />
                </div>
              ) : filtering ? (
                <p className="py-12 text-center text-sm text-muted-foreground">
                  <T>No tasks match your search.</T>
                </p>
              ) : (
                <>
                  <Empty>
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <Clock3Icon />
                      </EmptyMedia>
                      <EmptyDescription>
                        <T>No scheduled tasks yet.</T>
                      </EmptyDescription>
                    </EmptyHeader>
                    <Button
                      variant="secondary"
                      disabled={!creationEnvironmentId}
                      onClick={() => startTask()}
                    >
                      <T>Set up manually</T>
                    </Button>
                  </Empty>
                  <hr className="border-dashed" />
                  {templates}
                </>
              )}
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
      className="flex cursor-pointer items-start gap-4 rounded-xl p-3 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
    >
      <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted">
        <props.Icon className="size-5 text-muted-foreground" />
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="text-sm font-medium">{props.title}</span>
        <span className="text-sm text-muted-foreground">{props.prompt}</span>
        <span className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock3Icon aria-hidden className="size-3.5" />
          {props.schedule}
        </span>
      </span>
    </button>
  );
}
