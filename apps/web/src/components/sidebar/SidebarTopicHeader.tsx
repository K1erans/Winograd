import { useDroppable } from "@dnd-kit/core";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, TopicId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { TOPIC_NAME_MAX_LENGTH } from "@t3tools/contracts/threadTopics";
import * as Predicate from "effect/Predicate";
import { ChevronDownIcon, EllipsisIcon } from "lucide-react";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { type KeyboardEvent, type MouseEvent, useId, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { readLocalApi } from "../../localApi";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SidebarStatusDot, useHiddenThreadsDot } from "./SidebarProjectFolderHeader";

export function sidebarTopicRowId(topicKey: string) {
  return `topic:${topicKey}`;
}

function TopicRenameInput(props: {
  name: string;
  onNameChange: (name: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const settledRef = useRef(false);
  const gt = useGT();

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();

    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      props.onCancel();
    }
  };

  return (
    <input
      autoFocus
      value={props.name}
      dir="auto"
      maxLength={TOPIC_NAME_MAX_LENGTH}
      aria-label={gt`Topic name`}
      onChange={(event) => props.onNameChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit();
      }}
      className="-mx-1 min-w-0 flex-1 rounded-sm bg-card px-1 text-sm font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground"
    />
  );
}

export function SidebarTopicHeader(props: {
  rowId: string;
  dropId: string;
  dropOver: boolean;
  environmentId: EnvironmentId;
  topicId: TopicId;
  name: string;
  summary: string;
  count: number;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: () => void;
}) {
  const {
    rowId,
    dropId,
    dropOver,
    environmentId,
    topicId,
    name,
    summary,
    count,
    collapsed,
    hiddenThreads,
    onToggle,
  } = props;

  const gt = useGT();
  const dot = useHiddenThreadsDot(hiddenThreads);
  const m = useMessages();
  const detailId = useId();
  const countId = `${detailId}-count`;
  const canRename = useAtomValue(threadEnvironment.renameTopic.permissionAtom(environmentId));
  const renameTopic = useAtomCommand(threadEnvironment.renameTopic, { reportFailure: false });
  const [renamingName, setRenamingName] = useState<string | null>(null);
  const { setNodeRef } = useDroppable({ id: dropId, disabled: !canRename });

  if (renamingName !== null && !canRename) setRenamingName(null);

  const countLabel = gt`${plural(
    { count },
    {
      one: part`${{ count }} thread in this topic`,
      other: part`${{ count }} threads in this topic`,
    },
  )}`;

  const commitRename = () => {
    const trimmed = (renamingName ?? "").trim();
    setRenamingName(null);

    if (trimmed.length === 0 || trimmed === name) return;

    void (async () => {
      const result = await renameTopic({
        environmentId,
        input: { topicId, name: trimmed },
      });

      if (Predicate.isTagged(result, "Failure") && !isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Failed to rename topic")),
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred.")),
          }),
        );
      }
    })();
  };

  const openMenu = (position: { x: number; y: number }, source: ContextMenuSource) => {
    const api = readLocalApi();

    if (!api || !canRename) return;

    void (async () => {
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [{ id: "rename", label: gt`Rename topic`, icon: "pencil" }],
          position,
          source,
        ),
      );

      if (Predicate.isTagged(clicked, "Failure") || clicked.value === null) return;
      setRenamingName(name);
    })();
  };

  const openMenuFromButton = (event: MouseEvent<HTMLButtonElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    openMenu({ x: bounds.left, y: bounds.bottom }, contextMenuSourceOf(event));
  };

  const summaryLine = (
    <span
      id={detailId}
      className={cn(
        "block min-h-4 truncate text-xs text-sidebar-muted-foreground",
        canRename && "pe-7",
      )}
    >
      {summary}
    </span>
  );

  return (
    <li
      ref={setNodeRef}
      data-testid="sidebar-topic-header"
      data-drop-over={dropOver || undefined}
      className={cn(
        "group/topic relative mt-2 list-none rounded-(--control-radius) first:mt-0",
        dropOver && "bg-sidebar-row-hover ring-1 ring-inset ring-primary/70",
      )}
      onContextMenu={(event) => {
        if (renamingName !== null) return;
        event.preventDefault();
        openMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
      }}
    >
      {renamingName === null ? (
        <button
          type="button"
          data-sidebar-row={rowId}
          aria-expanded={!collapsed}
          aria-label={collapsed ? gt`Expand topic ${{ name }}` : gt`Collapse topic ${{ name }}`}
          aria-describedby={`${countId} ${detailId}`}
          onClick={onToggle}
          className="flex w-full cursor-pointer flex-col rounded-(--control-radius) px-(--sidebar-row-content-inset) py-1 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex h-6 w-full items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90">
              {name}
            </span>
            {dot ? <SidebarStatusDot dot={dot} /> : null}
            <span
              aria-hidden
              className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground"
            >
              {count}
            </span>
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
                collapsed && "-rotate-90",
              )}
            />
          </span>
          {summaryLine}
          <span id={countId} className="sr-only">
            {countLabel}
          </span>
        </button>
      ) : (
        <div className="flex flex-col px-(--sidebar-row-content-inset) py-1">
          <span className="flex h-6 w-full items-center gap-2">
            <TopicRenameInput
              name={renamingName}
              onNameChange={setRenamingName}
              onCommit={commitRename}
              onCancel={() => setRenamingName(null)}
            />
          </span>
          {summaryLine}
        </div>
      )}
      {canRename && renamingName === null ? (
        <span className="absolute right-1 bottom-0.5 flex items-center opacity-0 focus-within:opacity-100 group-hover/topic:opacity-100 pointer-coarse:opacity-100">
          <SharedTooltipTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Topic actions`}
                onClick={openMenuFromButton}
              />
            }
            label={gt`Topic actions`}
          >
            <EllipsisIcon aria-hidden />
          </SharedTooltipTrigger>
        </span>
      ) : null}
    </li>
  );
}
