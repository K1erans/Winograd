import type { ThreadListFilter } from "@t3tools/client-runtime/state/thread-list-filter";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react";
import { ListFilterIcon } from "lucide-react";
import type { ReactElement } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useOrganizeEnvironmentIds } from "../../state/organize";
import { organizeEntry } from "../organize/organizePage.logic";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";
import type { SidebarGroupBy } from "./sidebarViewFilter";

const SHOW_OPTIONS = [
  { value: "everything", label: msg("Everything") },
  {
    value: "chats",
    label: msg({ context: "sidebar filter, threads without a project" })`Chats`,
  },
  {
    value: "projects",
    label: msg({ context: "sidebar filter, threads that belong to a project" })`Projects`,
  },
] as const satisfies ReadonlyArray<{ value: ThreadListFilter["show"]; label: unknown }>;

const STATUS_OPTIONS = [
  { value: "active", label: msg({ context: "sidebar filter, threads still in play" })`Active` },
  { value: "needs-you", label: msg("Needs you") },
  { value: "working", label: msg({ context: "sidebar filter, threads running now" })`Working` },
  {
    value: "settled",
    label: msg({ context: "sidebar filter, threads with nothing left to do" })`Settled`,
  },
  { value: "all", label: msg({ context: "sidebar filter, every status" })`All` },
] as const satisfies ReadonlyArray<{ value: ThreadListFilter["status"]; label: unknown }>;

const LAST_ACTIVITY_OPTIONS = [
  { value: "any", label: msg({ context: "sidebar filter, any time" })`Any` },
  { value: "1d", label: msg({ context: "sidebar filter, within the last day" })`1d` },
  { value: "7d", label: msg({ context: "sidebar filter, within the last 7 days" })`7d` },
  { value: "30d", label: msg({ context: "sidebar filter, within the last 30 days" })`30d` },
] as const satisfies ReadonlyArray<{ value: ThreadListFilter["lastActivity"]; label: unknown }>;

const SCHEDULED_RUNS_OPTIONS = [
  {
    value: "shown",
    label: msg({ context: "sidebar filter, scheduled runs are listed" })`Shown`,
  },
  {
    value: "hidden",
    label: msg({ context: "sidebar filter, scheduled runs are not listed" })`Hidden`,
  },
] as const satisfies ReadonlyArray<{ value: ThreadListFilter["scheduledRuns"]; label: unknown }>;

const GROUP_BY_OPTIONS = [
  {
    value: "topic",
    label: msg({ context: "sidebar group by, threads with a shared goal" })`Topic`,
  },
  {
    value: "project",
    label: msg({ context: "sidebar group by, one folder per project" })`Project`,
  },
] as const satisfies ReadonlyArray<{ value: SidebarGroupBy; label: unknown }>;

const ALL_ENVIRONMENTS_VALUE = "";

const resolveOptions = <Value extends string>(
  options: ReadonlyArray<{ readonly value: Value; readonly label: string | Msg }>,
  resolve: MessageResolver,
) => options.map((option) => ({ value: option.value, label: resolve(option.label) }));

function FilterValue({ children }: { children: string }) {
  return (
    <MenuItemDetail className="min-w-0 max-w-40">
      <span className="block truncate">{children}</span>
    </MenuItemDetail>
  );
}

function FilterRadioSubmenu<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: Value;
  options: ReadonlyArray<{ readonly value: Value; readonly label: string }>;
  onChange: (value: Value) => void;
}) {
  const current = options.find((option) => option.value === value) ?? options[0];

  return (
    <MenuSub>
      <MenuSubTrigger>
        <span className="flex-1">{label}</span>
        {current ? <FilterValue>{current.label}</FilterValue> : null}
      </MenuSubTrigger>
      <MenuSubPopup>
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => {
            if (next === value) return;
            // SAFETY: the radio items are built from `options`, so every selected value is one of them.
            onChange(next as Value);
          }}
        >
          {options.map((option) => (
            <MenuRadioItem key={option.value} value={option.value}>
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}

export interface SidebarViewFilterMenuProps {
  /** The filter as it applies now (a machine choice is already dropped when it no longer applies). */
  filter: ThreadListFilter;
  onFilterChange: (next: ThreadListFilter) => void;
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>;
  active: boolean;
  onReset: () => void;
  groupBy: SidebarGroupBy;
  onGroupByChange: (next: SidebarGroupBy) => void;
  /** Opens Organize; `environment` is set only when it should open that one, not the default. */
  onOrganize: (environment: EnvironmentId | undefined) => void;
}

function OrganizeMenuItem(props: {
  /** The Machine filter's environment, if any. */
  readonly filtered: string | null;
  readonly onOrganize: (environment: EnvironmentId | undefined) => void;
}) {
  const supported = useOrganizeEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const entry = organizeEntry({ filtered: props.filtered, primary, supported });

  if (entry === null) return null;

  return (
    <>
      <MenuItem onClick={() => props.onOrganize(entry.environment)}>
        <T>Organize</T>
      </MenuItem>
      <MenuSeparator />
    </>
  );
}

export function SidebarViewFilterMenu({
  filter,
  onFilterChange,
  environments,
  active,
  onReset,
  groupBy,
  onGroupByChange,
  onOrganize,
}: SidebarViewFilterMenuProps): ReactElement {
  const gt = useGT();
  const resolve = useMessages();

  const showOptions = resolveOptions(SHOW_OPTIONS, resolve);
  const statusOptions = resolveOptions(STATUS_OPTIONS, resolve);
  const lastActivityOptions = resolveOptions(LAST_ACTIVITY_OPTIONS, resolve);
  const scheduledRunsOptions = resolveOptions(SCHEDULED_RUNS_OPTIONS, resolve);
  const groupByOptions = resolveOptions(GROUP_BY_OPTIONS, resolve);

  const environmentOptions = [
    {
      value: ALL_ENVIRONMENTS_VALUE,
      label: gt({ context: "sidebar filter, every machine" })`All`,
    },
    ...environments.map((environment) => ({
      value: environment.environmentId,
      label: environment.label,
    })),
  ];

  return (
    <Menu>
      <MenuTrigger
        render={
          <SidebarHeaderIconButton
            label={active ? gt`Filter threads (filters on)` : gt`Filter threads`}
          />
        }
      >
        <span className="relative grid size-4 place-items-center">
          <ListFilterIcon className="size-4" />
          {active ? (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-info ring-2 ring-sidebar"
            />
          ) : null}
        </span>
      </MenuTrigger>
      <MenuPopup align="start" side="bottom" className="w-[min(18rem,var(--available-width))]">
        <FilterRadioSubmenu
          label={gt({ context: "sidebar filter, what the thread list includes" })`Show`}
          value={filter.show}
          options={showOptions}
          onChange={(show) => onFilterChange({ ...filter, show })}
        />
        <FilterRadioSubmenu
          label={gt({ context: "sidebar filter, thread status" })`Status`}
          value={filter.status}
          options={statusOptions}
          onChange={(status) => onFilterChange({ ...filter, status })}
        />
        <FilterRadioSubmenu
          label={gt`Last activity`}
          value={filter.lastActivity}
          options={lastActivityOptions}
          onChange={(lastActivity) => onFilterChange({ ...filter, lastActivity })}
        />
        {environments.length > 1 ? (
          <FilterRadioSubmenu
            label={gt({ context: "sidebar filter, the environment a thread runs on" })`Machine`}
            value={filter.environmentId ?? ALL_ENVIRONMENTS_VALUE}
            options={environmentOptions}
            onChange={(next) =>
              onFilterChange({
                ...filter,
                environmentId: next === ALL_ENVIRONMENTS_VALUE ? null : next,
              })
            }
          />
        ) : null}
        <FilterRadioSubmenu
          label={gt`Scheduled runs`}
          value={filter.scheduledRuns}
          options={scheduledRunsOptions}
          onChange={(scheduledRuns) => onFilterChange({ ...filter, scheduledRuns })}
        />
        <MenuSeparator />
        <FilterRadioSubmenu
          label={gt`Group by`}
          value={groupBy}
          options={groupByOptions}
          onChange={onGroupByChange}
        />
        <MenuSeparator />
        {filter.show === "chats" ? (
          <OrganizeMenuItem filtered={filter.environmentId} onOrganize={onOrganize} />
        ) : null}
        <MenuItem disabled={!active} onClick={onReset}>
          <T>Reset to defaults</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

export function SidebarHiddenByFiltersRow({
  count,
  onReset,
}: {
  count: number;
  onReset: () => void;
}): ReactElement {
  const gt = useGT();

  const label = gt`${plural(
    { count },
    {
      one: part`${{ count }} thread hidden by filters`,
      other: part`${{ count }} threads hidden by filters`,
    },
  )}`;

  // One line at every width: the count truncates so Reset never wraps under it.
  return (
    <li className="flex list-none items-center gap-x-1 px-2 py-1 text-xs text-sidebar-muted-foreground">
      <span className="min-w-0 truncate">{label}</span>
      <span aria-hidden className="shrink-0">
        ·
      </span>
      <span className="shrink-0">
        <Button size="micro" variant="link" onClick={onReset}>
          <T context="sidebar filter, clears the filters">Reset</T>
        </Button>
      </span>
    </li>
  );
}
