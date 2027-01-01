import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_SIDEBAR_BOTS,
  removeSidebarBot,
  SIDEBAR_BOT_AVATAR_LABELS,
  SIDEBAR_BOT_AVATARS,
  SIDEBAR_BOT_THREAD_AVATARS_STORAGE_KEY,
  SIDEBAR_BOTS_COLLAPSED_STORAGE_KEY,
  SIDEBAR_BOTS_STORAGE_KEY,
  SidebarBotsSchema,
  SidebarBotThreadAvatarsSchema,
  upsertSidebarBot,
  type SidebarBot,
  type SidebarBotAvatar,
  type SidebarBotInteractionMode,
} from "@t3tools/client-runtime/sidebar-bots";
import {
  captainCounts,
  captainRowLine,
  captainRowStatus,
  captainWork,
  withCaptainRequests,
} from "@t3tools/client-runtime/state/captain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PencilIcon, PlusIcon, RotateCcwIcon } from "lucide-react";
import { memo, type MouseEvent as ReactMouseEvent, useId, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn, randomUUID } from "../../lib/utils";
import { captainRequestThreadsAtom, environmentThreadShells } from "../../state/threads";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { resolveSidebarThreadStatus } from "./SidebarThreadRow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";

function SidebarBotAvatarIcon({
  avatar,
  className,
}: {
  readonly avatar: SidebarBotAvatar;
  readonly className?: string;
}) {
  switch (avatar) {
    case "engineer":
      return (
        <svg aria-hidden className={cn("size-4.5 shrink-0", className)} viewBox="0 0 24 24">
          <path d="M6 10a6 6 0 0 1 12 0" className="fill-bot-engineer-hat" />
          <rect x="4" y="10" width="16" height="8.5" rx="4.2" className="fill-bot-engineer" />
          <circle cx="9.5" cy="14" r="1.3" className="fill-zinc-25" />
          <circle cx="14.5" cy="14" r="1.3" className="fill-zinc-25" />
          <circle cx="12" cy="4.2" r="1.6" className="fill-bot-engineer-hat" />
        </svg>
      );

    case "designer":
      return (
        <svg aria-hidden className={cn("size-4.5 shrink-0", className)} viewBox="0 0 24 24">
          <path d="M5.5 10.5c1-4 12-4 13 0" className="fill-bot-designer-hat" />
          <rect x="5" y="10" width="14" height="8.5" rx="4" className="fill-bot-designer" />
          <circle cx="9.5" cy="14" r="1.3" className="fill-zinc-25" />
          <circle cx="14.5" cy="14" r="1.3" className="fill-zinc-25" />
          <circle cx="12" cy="5" r="1.4" className="fill-bot-designer-hat" />
        </svg>
      );

    case "reviewer":
      return (
        <svg aria-hidden className={cn("size-4.5 shrink-0", className)} viewBox="0 0 24 24">
          <path d="M6 10 12 4.5 18 10Z" className="fill-bot-reviewer-hat" />
          <rect x="5" y="10" width="14" height="8.5" rx="3.8" className="fill-bot-reviewer" />
          <circle cx="9.5" cy="14" r="1.3" className="fill-zinc-25" />
          <circle cx="14.5" cy="14" r="1.3" className="fill-zinc-25" />
        </svg>
      );

    case "release":
      return (
        <svg aria-hidden className={cn("size-4.5 shrink-0", className)} viewBox="0 0 24 24">
          <path d="M6 10a6 6 0 0 1 12 0" className="fill-bot-release-hat" />
          <rect x="5" y="9.5" width="14" height="2" rx="1" className="fill-zinc-25" />
          <rect x="5.5" y="11" width="13" height="8" rx="4" className="fill-bot-release" />
          <circle cx="9.5" cy="14.8" r="1.2" className="fill-zinc-25" />
          <circle cx="14.5" cy="14.8" r="1.2" className="fill-zinc-25" />
        </svg>
      );

    case "tutor":
      return (
        <svg aria-hidden className={cn("size-4.5 shrink-0", className)} viewBox="0 0 24 24">
          <path d="M4.5 9.5 12 5.5l7.5 4L12 13Z" className="fill-bot-tutor-hat" />
          <rect x="5.5" y="11" width="13" height="8" rx="4" className="fill-bot-tutor" />
          <circle cx="9.5" cy="14.8" r="1.2" className="fill-zinc-25" />
          <circle cx="14.5" cy="14.8" r="1.2" className="fill-zinc-25" />
        </svg>
      );

    case "researcher":
      return (
        <svg aria-hidden className={cn("size-4.5 shrink-0", className)} viewBox="0 0 24 24">
          <path d="M6 10a6 6 0 0 1 12 0" className="fill-bot-researcher-hat" />
          <rect x="5" y="10" width="14" height="8.5" rx="4" className="fill-bot-researcher" />
          <circle cx="9.5" cy="14" r="1.3" className="fill-zinc-25" />
          <circle cx="14.5" cy="14" r="1.3" className="fill-zinc-25" />
        </svg>
      );
  }
}

const CAPTAIN_STATUS_DOT_CLASS = {
  attention: "bg-warning",
  failed: "bg-error",
  working: "bg-info",
  unread: "bg-success",
} as const;

const SidebarCaptainRow = memo(function SidebarCaptainRow({
  thread,
  avatar,
  isActive,
  onSelect,
  onContextMenu,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly avatar: SidebarBotAvatar;
  readonly isActive: boolean;
  readonly onSelect: (thread: EnvironmentThreadShell) => void;
  readonly onContextMenu: (
    thread: EnvironmentThreadShell,
    event: ReactMouseEvent<HTMLElement>,
  ) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);

  const captainNeeds = useAtomValue(captainRequestThreadsAtom(threadRef));
  const captainWorkers = useAtomValue(environmentThreadShells.captainWorkersAtom(threadRef));
  const resolvedStatus = resolveSidebarThreadStatus(
    withCaptainRequests(thread, captainNeeds),
    lastVisitedAt,
    null,
    gt,
  );
  const work = captainWork(captainWorkers, captainNeeds);
  const { status } = captainRowStatus(resolvedStatus.status, thread, work);
  const captainLine = captainRowLine(thread, captainNeeds, messages);
  const counts = captainCounts(thread, captainNeeds);
  const workingCount = (captainLine ?? counts).working;

  const statusDotKind =
    status === "approval" ||
    status === "input" ||
    status === "action" ||
    status === "request" ||
    status === "limited"
      ? "attention"
      : status === "failed"
        ? "failed"
        : status === "working" || status === "preparing" || status === "waiting"
          ? "working"
          : resolvedStatus.isUnread
            ? "unread"
            : null;

  return (
    <li className="list-none">
      <button
        type="button"
        data-sidebar-row={threadKey}
        aria-current={isActive ? "page" : undefined}
        onClick={() => onSelect(thread)}
        onContextMenu={(event) => onContextMenu(thread, event)}
        className={cn(
          "flex w-full cursor-pointer items-start gap-2.5 rounded-md px-(--sidebar-row-content-inset) py-1.5 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[thread-move-over]:bg-sidebar-row-selected data-[thread-move-over]:ring-2 data-[thread-move-over]:ring-inset data-[thread-move-over]:ring-ring",
          isActive && "bg-sidebar-row-selected",
        )}
      >
        <span className="relative mt-0.5 flex shrink-0">
          <SidebarBotAvatarIcon avatar={avatar} />
          {statusDotKind !== null ? (
            <span
              aria-hidden
              className={cn(
                "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-sidebar",
                CAPTAIN_STATUS_DOT_CLASS[statusDotKind],
              )}
            />
          ) : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground">
              {thread.title}
            </span>
            {workingCount > 0 ? (
              <span className="shrink-0 rounded-full bg-sidebar-control-surface px-1.5 py-0.5 text-2xs font-medium text-sidebar-muted-foreground tabular-nums">
                {workingCount}
              </span>
            ) : null}
          </span>
          {captainLine ? (
            <span
              className={cn(
                "block truncate text-xs",
                statusDotKind === "attention"
                  ? "text-warning-foreground"
                  : "text-sidebar-muted-foreground",
              )}
            >
              {captainLine.text}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
});

type BotEditorRequest =
  | { readonly kind: "create" }
  | { readonly kind: "edit"; readonly bot: SidebarBot };

function SidebarBotEditorDialog({
  request,
  onSave,
  onDelete,
  onClose,
}: {
  readonly request: BotEditorRequest;
  readonly onSave: (bot: SidebarBot) => void;
  readonly onDelete?: (botId: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const nameId = useId();
  const promptId = useId();

  const initialBot = request.kind === "edit" ? request.bot : null;
  const [name, setName] = useState(initialBot?.name ?? "");
  const [avatar, setAvatar] = useState<SidebarBotAvatar>(initialBot?.avatar ?? "engineer");
  const [prompt, setPrompt] = useState(initialBot?.prompt ?? "");

  const [interactionMode, setInteractionMode] = useState<SidebarBotInteractionMode>(
    initialBot?.interactionMode ?? "default",
  );

  const canSubmit = name.trim().length > 0;

  const handleSubmit = () => {
    const trimmedName = name.trim();

    if (trimmedName.length === 0) return;

    const id = initialBot?.id ?? `bot-${randomUUID()}`;

    onSave({
      id,
      name: trimmedName,
      avatar,
      prompt,
      interactionMode,
    });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{request.kind === "edit" ? <T>Edit bot</T> : <T>New bot</T>}</DialogTitle>
          <DialogDescription>
            <T>
              Save a reusable captain role with starter instructions. Clicking a bot opens a new
              captain thread that can run other threads for you.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              handleSubmit();
            }}
          >
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">
                <T>Avatar</T>
              </span>
              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={gt`Bot avatar`}>
                {SIDEBAR_BOT_AVATARS.map((option) => {
                  const selected = option === avatar;
                  const label = m(SIDEBAR_BOT_AVATAR_LABELS[option]);

                  return (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={label}
                      onClick={() => setAvatar(option)}
                      className={cn(
                        "flex size-9 cursor-pointer items-center justify-center rounded-lg border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        selected
                          ? "border-ring bg-accent"
                          : "border-border/70 bg-background hover:bg-accent/50",
                      )}
                    >
                      <SidebarBotAvatarIcon avatar={option} className="size-5" />
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={nameId} className="block text-xs font-medium text-foreground">
                <T>Name</T>
              </label>
              <Input
                id={nameId}
                placeholder={gt`Lead Engineer`}
                value={name}
                autoFocus
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">
                <T>Mode</T>
              </span>
              <RadioGroup
                value={interactionMode}
                onValueChange={(value) => {
                  if (value === "default" || value === "plan") setInteractionMode(value);
                }}
              >
                <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Radio value="default" />
                  <span>
                    <T>Default</T>
                  </span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Radio value="plan" />
                  <span>
                    <T>Plan</T>
                  </span>
                </label>
              </RadioGroup>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={promptId} className="block text-xs font-medium text-foreground">
                <T>Starter prompt</T>
              </label>
              <Textarea
                id={promptId}
                rows={4}
                placeholder={gt`Describe the role, focus, or checklist this bot should start with…`}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter>
          {initialBot && onDelete ? (
            <Button
              variant="destructive-outline"
              onClick={() => {
                onDelete(initialBot.id);
                onClose();
              }}
            >
              <T>Delete</T>
            </Button>
          ) : null}
          <div className="ms-auto flex items-center gap-2">
            <Button variant="outline" onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" form={formId} disabled={!canSubmit}>
              {request.kind === "edit" ? <T>Save</T> : <T>Create bot</T>}
            </Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const EMPTY_THREAD_AVATARS: Record<string, SidebarBotAvatar> = {};

export const SidebarBotsSection = memo(function SidebarBotsSection({
  captainThreads,
  routeThreadKey,
  disabled,
  onLaunchBot,
  onSelectCaptain,
  onCaptainContextMenu,
}: {
  readonly captainThreads: readonly EnvironmentThreadShell[];
  readonly routeThreadKey: string | null;
  readonly disabled: boolean;
  readonly onLaunchBot: (bot: SidebarBot) => void;
  readonly onSelectCaptain: (thread: EnvironmentThreadShell) => void;
  readonly onCaptainContextMenu: (
    thread: EnvironmentThreadShell,
    event: ReactMouseEvent<HTMLElement>,
  ) => void;
}) {
  const gt = useGT();

  const [bots, setBots] = useLocalStorage(
    SIDEBAR_BOTS_STORAGE_KEY,
    DEFAULT_SIDEBAR_BOTS,
    SidebarBotsSchema,
  );

  const [collapsed, setCollapsed] = useLocalStorage(
    SIDEBAR_BOTS_COLLAPSED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );

  const [avatarsByThreadKey] = useLocalStorage(
    SIDEBAR_BOT_THREAD_AVATARS_STORAGE_KEY,
    EMPTY_THREAD_AVATARS,
    SidebarBotThreadAvatarsSchema,
  );

  const [editorRequest, setEditorRequest] = useState<BotEditorRequest | null>(null);

  return (
    <section
      aria-label={gt`Bots`}
      data-testid="sidebar-bots-section"
      className="mb-3 flex flex-col gap-0.5"
    >
      <div className="group/bots-header flex items-center justify-between gap-1 px-(--sidebar-row-content-inset) py-1">
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((current) => !current)}
          className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span>
            <T>Bots</T>
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3 transition-transform duration-150", collapsed && "-rotate-90")}
          />
        </button>
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={gt`Add bot`}
              onClick={() => setEditorRequest({ kind: "create" })}
              className="flex size-5 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground opacity-0 transition-opacity outline-none group-hover/bots-header:opacity-100 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={gt`Add bot`}
        >
          <PlusIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      </div>
      {!collapsed ? (
        <>
          {captainThreads.length > 0 ? (
            <ul aria-label={gt`Active bots`} className="flex flex-col gap-px">
              {captainThreads.map((thread) => {
                const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

                return (
                  <SidebarCaptainRow
                    key={threadKey}
                    thread={thread}
                    avatar={avatarsByThreadKey[threadKey] ?? "engineer"}
                    isActive={routeThreadKey === threadKey}
                    onSelect={onSelectCaptain}
                    onContextMenu={onCaptainContextMenu}
                  />
                );
              })}
            </ul>
          ) : null}
          {bots.length === 0 ? (
            captainThreads.length === 0 ? (
              <div className="flex items-center justify-between gap-2 px-(--sidebar-row-content-inset) py-1 text-xs text-sidebar-muted-foreground">
                <span>
                  <T>No bots</T>
                </span>
                <button
                  type="button"
                  onClick={() => setBots(DEFAULT_SIDEBAR_BOTS)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-2xs font-medium text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <RotateCcwIcon aria-hidden className="size-3" />
                  <T>Reset defaults</T>
                </button>
              </div>
            ) : null
          ) : (
            <ul
              aria-label={gt`Bot presets`}
              className={cn(
                "flex flex-col gap-px",
                captainThreads.length > 0 && "mt-1 border-t border-sidebar-border/60 pt-1",
              )}
            >
              {bots.map((bot) => (
                <li key={bot.id} className="group/bot-row relative flex items-center">
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onLaunchBot(bot)}
                    className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md pr-7 pl-(--sidebar-row-content-inset) text-left text-sm font-medium text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
                  >
                    <SidebarBotAvatarIcon avatar={bot.avatar} />
                    <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                  </button>
                  <SharedTooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label={gt`Edit ${{ bot: bot.name }}`}
                        onClick={() => setEditorRequest({ kind: "edit", bot })}
                        className="absolute right-1 flex size-6 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground opacity-0 transition-opacity outline-none group-hover/bot-row:opacity-100 hover:bg-sidebar-control-surface hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    }
                    label={gt`Edit ${{ bot: bot.name }}`}
                  >
                    <PencilIcon aria-hidden className="size-3" />
                  </SharedTooltipTrigger>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
      {editorRequest !== null ? (
        <SidebarBotEditorDialog
          key={editorRequest.kind === "edit" ? editorRequest.bot.id : "create"}
          request={editorRequest}
          onSave={(bot) => setBots((current) => upsertSidebarBot(current, bot))}
          onDelete={(botId) => setBots((current) => removeSidebarBot(current, botId))}
          onClose={() => setEditorRequest(null)}
        />
      ) : null}
    </section>
  );
});
