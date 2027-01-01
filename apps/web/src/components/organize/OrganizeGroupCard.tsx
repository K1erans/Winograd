import { useDraggable, useDroppable } from "@dnd-kit/core";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrganizeChat, OrganizeGroup, OrganizeGroupId } from "@t3tools/contracts/organize";
import { plural, part, T, useGT } from "gt-react";
import { ArrowRightLeftIcon, FolderIcon, FolderPlusIcon, GripVerticalIcon } from "lucide-react";
import { useRef, useState, type ReactNode, type Ref } from "react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { acceptInterrupted, type MoveTarget, type OrganizeOutcome } from "./organizePage.logic";

const NO_PARENT = "no-parent";

/** Element ids the page moves focus to after a change takes a group off the screen. */
export const proposedGroupDomId = (id: OrganizeGroupId) => `organize-group-${id}`;
export const doneGroupDomId = (id: OrganizeGroupId) => `organize-done-${id}`;

/** A chat's title, or `untitled` for a chat that has none. */
export const chatTitle = (title: string, untitled: string) =>
  title.trim() === "" ? untitled : title;

/** The frame every group shares; `label` names the region for assistive tech. */
function GroupFrame({
  ref,
  id,
  label,
  dropOver = false,
  header,
  children,
}: {
  readonly ref?: Ref<HTMLElement>;
  readonly id: string;
  readonly label: string;
  readonly dropOver?: boolean;
  readonly header: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section
      ref={ref}
      id={id}
      tabIndex={-1}
      aria-label={label}
      data-drop-over={dropOver ? "true" : undefined}
      className={cn(
        "flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        dropOver && "bg-accent/50 ring-1 ring-ring/50",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">{header}</div>
      {children}
    </section>
  );
}

function GroupTitle(props: { readonly icon: ReactNode; readonly label: string }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2 font-medium">
      {props.icon}
      <span className="truncate">{props.label}</span>
    </span>
  );
}

/** Always mounted, so screen readers announce the result when it arrives. */
function OutcomeNote(props: { readonly outcome: OrganizeOutcome | undefined }) {
  const gt = useGT();
  const outcome = props.outcome;
  const untitled = gt`Untitled chat`;

  const summary =
    outcome === undefined
      ? null
      : outcome.action === "accept"
        ? gt`${plural({ count: outcome.count }, { one: part`Moved ${{ count: outcome.count }} chat.`, other: part`Moved ${{ count: outcome.count }} chats.` })}`
        : gt`${plural({ count: outcome.count }, { one: part`Returned ${{ count: outcome.count }} chat to Chats.`, other: part`Returned ${{ count: outcome.count }} chats to Chats.` })}`;

  return (
    <div role="status" className="flex flex-col gap-0.5 text-xs empty:-mt-2">
      {outcome === undefined ? null : outcome.error === null ? (
        <p className="text-muted-foreground">{summary}</p>
      ) : (
        <p className="text-destructive">{outcome.error}</p>
      )}
      {[...(outcome?.skipped ?? []), ...(outcome?.notes ?? [])].map((entry) => (
        <p key={entry.threadId} className="text-muted-foreground">
          {gt`${{ title: chatTitle(entry.title ?? "", untitled) }}: ${{ reason: entry.reason }}`}
        </p>
      ))}
    </div>
  );
}

function ProjectName(props: {
  readonly name: string;
  readonly disabled: boolean;
  /** Resolves false when the server refused the name. */
  readonly onRename: (name: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(props.name);

  const commit = async () => {
    const name = draft.trim();

    if (name === "" || name === props.name) {
      setDraft(props.name);

      return;
    }

    if (!(await props.onRename(name))) setDraft(props.name);
  };

  return (
    <Input
      size="sm"
      maxLength={200}
      aria-label={gt`Project name`}
      className="min-w-0 flex-1"
      value={draft}
      disabled={props.disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;

        if (event.key === "Enter") event.currentTarget.blur();

        if (event.key === "Escape") setDraft(props.name);
      }}
    />
  );
}

function ParentPicker(props: {
  readonly parentProjectId: ProjectId | null;
  readonly options: ReadonlyArray<{ readonly id: ProjectId; readonly label: string }>;
  readonly disabled: boolean;
  readonly onChange: (parentProjectId: ProjectId | null) => void;
}) {
  const gt = useGT();
  const parent = props.options.find((option) => option.id === props.parentProjectId);

  if (props.options.length === 0) return null;

  return (
    <div className="flex items-center gap-2">
      <span className="shrink-0 text-xs text-muted-foreground">{gt`Parent project`}</span>
      <Select
        value={parent?.id ?? NO_PARENT}
        disabled={props.disabled}
        onValueChange={(next) =>
          props.onChange(props.options.find((option) => option.id === next)?.id ?? null)
        }
      >
        <SelectTrigger size="sm" aria-label={gt`Parent project`} className="min-w-0 sm:w-64">
          <SelectValue>{parent?.label ?? gt`No parent`}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          <SelectItem value={NO_PARENT}>{gt`No parent`}</SelectItem>
          {props.options.map((option) => (
            <SelectItem key={option.id} value={option.id}>
              {option.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function ChatRow(props: {
  readonly chat: OrganizeChat;
  readonly groupId: OrganizeGroupId;
  readonly locked: boolean;
  readonly targets: ReadonlyArray<MoveTarget>;
  readonly onMove: (toGroupId: OrganizeGroupId | null) => void;
}) {
  const gt = useGT();
  const { chat } = props;
  const untitled = gt`Untitled chat`;
  const title = chatTitle(chat.title, untitled);
  // Where the menu sends focus once it closes: the row is about to leave this group.
  const movedTo = useRef<OrganizeGroupId | null | undefined>(undefined);
  // An interrupted accept already moved it; only finishing the accept is left.
  const moved = chat.state === "moved";

  const { listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: chat.threadId,
    disabled: props.locked,
  });

  const move = (toGroupId: OrganizeGroupId | null) => {
    movedTo.current = toGroupId;
    props.onMove(toGroupId);
  };

  return (
    <li
      ref={setNodeRef}
      className={cn(
        "flex min-w-0 items-center gap-2 rounded-md px-1 py-0.5",
        isDragging && "opacity-40",
      )}
    >
      <span
        ref={setActivatorNodeRef}
        {...listeners}
        aria-hidden
        data-testid="organize-drag-handle"
        className={cn(
          "flex shrink-0 touch-none select-none items-center text-muted-foreground",
          props.locked ? "opacity-40" : "cursor-grab active:cursor-grabbing",
        )}
      >
        <GripVerticalIcon className="size-3.5" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{title}</span>
          {moved ? (
            <Badge variant="outline" size="sm">
              {gt({ context: "a chat accept moved into a project" })`Moved`}
            </Badge>
          ) : null}
        </span>
        {chat.note === undefined ? null : (
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <Badge variant="warning" size="sm">
              {gt`Can't move now`}
            </Badge>
            <span className="truncate">{chat.note}</span>
          </span>
        )}
      </div>
      {moved ? null : (
        <Menu>
          <MenuTrigger
            disabled={props.locked}
            render={
              <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Move ${{ title }} to…`} />
            }
          >
            <ArrowRightLeftIcon />
          </MenuTrigger>
          <MenuPopup
            align="end"
            finalFocus={() => {
              const to = movedTo.current;
              movedTo.current = undefined;

              const group =
                to === undefined
                  ? null
                  : document.getElementById(proposedGroupDomId(to ?? props.groupId));

              if (group === null) return true;
              // Returned, the menu would focus the group's first button (Drop); the group itself is safer.
              group.focus();

              return false;
            }}
          >
            {props.targets.map((target) => (
              <MenuItem key={target.id} onClick={() => move(target.id)}>
                {target.firstChat === null
                  ? target.label
                  : gt`${{ label: target.label }} (with ${{ title: chatTitle(target.firstChat, untitled) }})`}
              </MenuItem>
            ))}
            {props.targets.length > 0 ? <MenuSeparator /> : null}
            <MenuItem onClick={() => move(null)}>{gt`Leave in Chats`}</MenuItem>
          </MenuPopup>
        </Menu>
      )}
    </li>
  );
}

export function ProposedGroupCard(props: {
  readonly group: OrganizeGroup;
  readonly label: string;
  /** No edit: a sweep or command is running, or this client may not edit. */
  readonly editLocked: boolean;
  /** No accept: a sweep or command is running, or this client may not accept. */
  readonly acceptLocked: boolean;
  readonly parentOptions: ReadonlyArray<{ readonly id: ProjectId; readonly label: string }>;
  readonly targets: ReadonlyArray<MoveTarget>;
  readonly outcome: OrganizeOutcome | undefined;
  readonly onAccept: () => void;
  readonly onDrop: () => void;
  readonly onRename: (name: string) => Promise<boolean>;
  readonly onSetParent: (parentProjectId: ProjectId | null) => void;
  readonly onMove: (chat: OrganizeChat, toGroupId: OrganizeGroupId | null) => void;
}) {
  const gt = useGT();
  const { group } = props;
  // The server refuses every edit of a group whose accept was interrupted, and takes a retry.
  const interrupted = acceptInterrupted(group);
  const editLocked = props.editLocked || interrupted;
  const { setNodeRef, isOver } = useDroppable({ id: group.id, disabled: editLocked });

  const actions = (
    <span className="flex shrink-0 items-center gap-1.5">
      <Button size="sm" variant="outline" disabled={editLocked} onClick={props.onDrop}>
        {gt({ context: "reject a proposed group" })`Drop`}
      </Button>
      <Button size="sm" disabled={props.acceptLocked} onClick={props.onAccept}>
        {interrupted ? gt`Finish accepting` : gt({ context: "accept a proposed group" })`Accept`}
      </Button>
    </span>
  );

  return (
    <GroupFrame
      id={proposedGroupDomId(group.id)}
      label={props.label}
      ref={setNodeRef}
      dropOver={isOver}
      header={
        group.target.kind === "project" ? (
          <>
            <GroupTitle icon={<FolderIcon aria-hidden className="size-4" />} label={props.label} />
            {actions}
          </>
        ) : (
          <>
            <FolderPlusIcon aria-hidden className="size-4 shrink-0" />
            <ProjectName
              key={group.target.name}
              name={group.target.name}
              disabled={editLocked}
              onRename={props.onRename}
            />
            {actions}
          </>
        )
      }
    >
      {interrupted ? (
        <p className="text-xs text-muted-foreground">
          {gt`Organize was interrupted while moving these chats.`}
        </p>
      ) : null}
      {group.target.kind === "new" ? (
        <ParentPicker
          parentProjectId={group.target.parentProjectId}
          options={props.parentOptions}
          disabled={editLocked}
          onChange={props.onSetParent}
        />
      ) : null}
      <ul className="flex flex-col gap-0.5">
        {group.chats.map((chat) => (
          <ChatRow
            key={chat.threadId}
            chat={chat}
            groupId={group.id}
            locked={editLocked}
            targets={props.targets}
            onMove={(toGroupId) => props.onMove(chat, toGroupId)}
          />
        ))}
      </ul>
      <OutcomeNote outcome={props.outcome} />
    </GroupFrame>
  );
}

function ChatState(props: { readonly chat: OrganizeChat }) {
  const gt = useGT();
  const { chat } = props;

  const state = {
    proposed: null,
    moved: gt({ context: "a chat accept moved into a project" })`Moved`,
    skipped: gt({ context: "a chat accept could not move" })`Not moved`,
    returned: gt({ context: "a chat undo put back in Chats" })`Back in Chats`,
  }[chat.state];

  return (
    <li className="flex min-w-0 flex-col px-1 py-0.5">
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate">{chatTitle(chat.title, gt`Untitled chat`)}</span>
        {state === null ? null : (
          <Badge variant="outline" size="sm">
            {state}
          </Badge>
        )}
      </span>
      {chat.note === undefined ? null : (
        <span className="text-xs text-muted-foreground">{chat.note}</span>
      )}
    </li>
  );
}

export function DoneGroupCard(props: {
  readonly group: OrganizeGroup;
  readonly label: string;
  /** No undo: a command is running, or this client may not undo. */
  readonly locked: boolean;
  readonly outcome: OrganizeOutcome | undefined;
  readonly onUndo: () => void;
}) {
  const gt = useGT();

  return (
    <GroupFrame
      id={doneGroupDomId(props.group.id)}
      label={props.label}
      header={
        <>
          <GroupTitle icon={<FolderIcon aria-hidden className="size-4" />} label={props.label} />
          <Button size="sm" variant="outline" disabled={props.locked} onClick={props.onUndo}>
            {gt`Undo`}
          </Button>
        </>
      }
    >
      <ul className="flex flex-col gap-0.5">
        {props.group.chats.map((chat) => (
          <ChatState key={chat.threadId} chat={chat} />
        ))}
      </ul>
      <OutcomeNote outcome={props.outcome} />
    </GroupFrame>
  );
}

/** An accept or undo whose group has left the board, such as one where nothing moved. */
export function OutcomeCard(props: { readonly label: string; readonly outcome: OrganizeOutcome }) {
  return (
    <GroupFrame
      id={doneGroupDomId(props.outcome.group.id)}
      label={props.label}
      header={
        <GroupTitle icon={<FolderIcon aria-hidden className="size-4" />} label={props.label} />
      }
    >
      <OutcomeNote outcome={props.outcome} />
    </GroupFrame>
  );
}

export function LeaveInChatsTarget(props: { readonly locked: boolean }) {
  const gt = useGT();
  const { setNodeRef, isOver } = useDroppable({ id: LEAVE_IN_CHATS, disabled: props.locked });

  return (
    <section
      ref={setNodeRef}
      aria-label={gt`Leave in Chats`}
      data-drop-over={isOver ? "true" : undefined}
      className={cn(
        "rounded-xl border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground",
        isOver && "bg-accent/50 ring-1 ring-ring/50",
      )}
    >
      <T>Drop a chat here to leave it in Chats.</T>
    </section>
  );
}

export const LEAVE_IN_CHATS = "organize:leave-in-chats";
