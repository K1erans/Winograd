import { useAtomValue } from "@effect/atom-react";
import type {
  AddonSnapshot,
  AddonRow,
  AddonRowAction,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  CheckIcon,
  ClockIcon,
  CpuIcon,
  DatabaseIcon,
  EyeIcon,
  GitBranchIcon,
  GlobeIcon,
  HashIcon,
  InfoIcon,
  LinkIcon,
  RocketIcon,
  StarIcon,
  TagIcon,
  TerminalIcon,
  TriangleAlertIcon,
  UserIcon,
  XIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactElement, type ReactNode } from "react";

import { runAddonAction, runAddonEffect } from "../../addons/effects";
import { useAddonThreadProjection, useAddonWriteAccess } from "../../addons/hooks";
import { addonEnvironment } from "../../addons/state";
import { isWebUrl } from "../../browser/webUrl";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { resolveAddonThreadDetailsItems, type AddonThreadDetailsItem } from "./threadDetailsItems";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

const ICON_CLASS = cn(THREAD_DETAILS_PANEL_ICON_CLASS, "size-3.5");

const iconElement = (Icon: LucideIcon) => <Icon className={ICON_CLASS} aria-hidden />;

// A Map of ready elements, so an icon name this client does not know yet looks up as nothing.
const ICONS = new Map<string, ReactElement>(
  Object.entries({
    activity: iconElement(ActivityIcon),
    "alert-triangle": iconElement(TriangleAlertIcon),
    check: iconElement(CheckIcon),
    clock: iconElement(ClockIcon),
    cpu: iconElement(CpuIcon),
    database: iconElement(DatabaseIcon),
    eye: iconElement(EyeIcon),
    "git-branch": iconElement(GitBranchIcon),
    "git-pull-request": iconElement(PullRequestGlyph.pullRequest),
    globe: iconElement(GlobeIcon),
    hash: iconElement(HashIcon),
    info: iconElement(InfoIcon),
    link: iconElement(LinkIcon),
    rocket: iconElement(RocketIcon),
    star: iconElement(StarIcon),
    tag: iconElement(TagIcon),
    terminal: iconElement(TerminalIcon),
    user: iconElement(UserIcon),
    x: iconElement(XIcon),
    zap: iconElement(ZapIcon),
  } satisfies Record<NonNullable<AddonRow["icon"]>, ReactElement>),
);

const TONE_CLASS = new Map<string, string>(
  Object.entries({
    default: "text-foreground/80",
    muted: "text-muted-foreground",
    success: "text-success-foreground",
    warning: "text-warning-foreground",
    danger: "text-error-foreground",
  } satisfies Record<AddonRow["tone"], string>),
);

const NO_SNAPSHOT = Atom.make<AddonSnapshot | null>(null);

/**
 * The rows the shown environment's add-ons contribute, with each add-on's name. Without an
 * environment, or while add-ons are off, there are none and nothing subscribes.
 */
export function useAddonThreadDetailsItems(environmentId: EnvironmentId | null) {
  const snapshot = useAtomValue(
    environmentId === null ? NO_SNAPSHOT : addonEnvironment.snapshotAtom(environmentId),
  );

  const items = resolveAddonThreadDetailsItems(snapshot?.rows ?? []);
  const addonNames = new Map((snapshot?.addons ?? []).map((addon) => [addon.id, addon.name]));

  return { items, addonNames };
}

/** One add-on row on the thread details card. A throwing row degrades only itself. */
export function AddonThreadDetailsRow({
  environmentId,
  threadId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly item: AddonThreadDetailsItem;
}) {
  const gt = useGT();
  const projection = useAddonThreadProjection(environmentId, threadId);

  const result = projection?.rows.find(
    (candidate) => candidate.addonId === item.addonId && candidate.rowId === item.rowId,
  );

  if (result === undefined || result.status === "hidden") return null;

  if (result.status === "error") {
    return (
      <RowFrame item={item} icon={undefined}>
        <SharedTooltipTrigger
          render={
            <span
              tabIndex={0}
              className="min-w-0 flex-1 cursor-default truncate text-end text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={result.message}
          side="left"
          sideOffset={16}
        >
          {gt`Couldn't render`}
        </SharedTooltipTrigger>
      </RowFrame>
    );
  }

  const { row } = result;

  return (
    <RowFrame
      item={item}
      icon={row.icon}
      subtext={row.subtext}
      actions={
        row.actions.length > 0 ? (
          <div className="flex flex-wrap gap-1 px-2 pt-1">
            {row.actions.map((action, index) => (
              <AddonRowActionButton
                // The server addresses an action by its index, so the index is its identity.
                // oxlint-disable-next-line react/no-array-index-key
                key={index}
                environmentId={environmentId}
                threadId={threadId}
                item={item}
                action={action}
                index={index}
              />
            ))}
          </div>
        ) : null
      }
    >
      {row.link !== undefined && isWebUrl(row.link) ? (
        <button
          type="button"
          className={cn(
            "min-w-0 flex-1 cursor-pointer truncate rounded-sm text-end font-medium tabular-nums underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            TONE_CLASS.get(row.tone),
          )}
          onClick={() =>
            void runAddonEffect(
              environmentId,
              item.addonId,
              { kind: "openExternal", url: row.link! },
              { threadId },
            )
          }
        >
          {row.value}
        </button>
      ) : (
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-end font-medium tabular-nums",
            TONE_CLASS.get(row.tone),
          )}
        >
          {row.value}
        </span>
      )}
    </RowFrame>
  );
}

function RowFrame(props: {
  readonly item: AddonThreadDetailsItem;
  readonly icon: AddonRow["icon"];
  readonly subtext?: string | undefined;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  const icon = props.icon === undefined ? undefined : ICONS.get(props.icon);

  return (
    <ThreadDetailsSection
      headingId={`thread-details-${props.item.id}-heading`}
      title={props.item.label}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="flex h-6 min-w-0 items-center gap-2 px-2.5 text-xs">
        {icon}
        <span className="max-w-28 shrink-0 truncate text-muted-foreground">{props.item.label}</span>
        {props.children}
      </div>
      {props.subtext !== undefined && props.subtext !== "" ? (
        <p className="px-2.5 pb-0.5 text-2xs text-muted-foreground">{props.subtext}</p>
      ) : null}
      {props.actions}
    </ThreadDetailsSection>
  );
}

function AddonRowActionButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly item: AddonThreadDetailsItem;
  readonly action: AddonRowAction;
  readonly index: number;
}) {
  const gt = useGT();
  const canWrite = useAddonWriteAccess(props.environmentId);
  const [pending, setPending] = useState(false);
  const blocked = props.action.kind === "op" && props.action.access === "write" && !canWrite;

  const run = () => {
    if (blocked || pending) return;

    setPending(true);

    const settled =
      props.action.kind === "effect"
        ? runAddonEffect(props.environmentId, props.item.addonId, props.action.effect, {
            threadId: props.threadId,
          })
        : runAddonAction(props.environmentId, props.item.addonId, {
            kind: "row",
            threadId: props.threadId,
            rowId: props.item.rowId,
            actionIndex: props.index,
          });

    void settled.finally(() => setPending(false));
  };

  const content = (
    <>
      {pending ? <Spinner size="xs" /> : null}
      {props.action.label}
    </>
  );

  const controlProps = {
    variant: "ghost",
    size: "sm",
    part: "meta",
    tone: "primary",
    disabled: pending,
    // Not `disabled`: a disabled button takes no pointer events, so its tooltip could not open.
    "aria-disabled": blocked || undefined,
    onClick: run,
  } as const;

  if (!blocked) return <ThreadDetailsControl {...controlProps}>{content}</ThreadDetailsControl>;

  return (
    <SharedTooltipTrigger
      render={<ThreadDetailsControl {...controlProps} />}
      label={gt`Your connection can't make changes on this environment.`}
    >
      {content}
    </SharedTooltipTrigger>
  );
}
