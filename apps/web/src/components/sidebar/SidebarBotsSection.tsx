import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  SIDEBAR_BOT_AVATAR_LABELS,
  SIDEBAR_BOT_AVATARS,
  SIDEBAR_BOT_THREAD_AVATARS_STORAGE_KEY,
  SIDEBAR_BOTS_COLLAPSED_STORAGE_KEY,
  SidebarBotThreadAvatarsSchema,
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
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PinIcon, PlusIcon, StickyNoteIcon } from "lucide-react";
import {
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useId,
  useState,
} from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { captainRequestThreadsAtom, environmentThreadShells } from "../../state/threads";
import { textDirection } from "../../textDirection";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { resolveSidebarThreadStatus, ThreadRenameInput } from "./SidebarThreadRow";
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
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";

export interface SidebarCaptainProjectOption {
  readonly key: string;
  readonly projectRef: ScopedProjectRef | null;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly environmentLabel: string | null;
  readonly captainModeEnabled: boolean;
  readonly isScratch?: boolean;
}

export interface CreateCaptainRequest {
  readonly projectOption: SidebarCaptainProjectOption;
  readonly avatar: SidebarBotAvatar;
  readonly prompt: string;
  readonly interactionMode: SidebarBotInteractionMode;
}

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
  projectLabel,
  isActive,
  isRenaming,
  renamingTitle,
  onSelect,
  onStartRename,
  onRenameTitleChange,
  onCommitRename,
  onCancelRename,
  onContextMenu,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly avatar: SidebarBotAvatar;
  readonly projectLabel: string | null;
  readonly isActive: boolean;
  readonly isRenaming: boolean;
  readonly renamingTitle: string;
  readonly onSelect: (thread: EnvironmentThreadShell) => void;
  readonly onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onRenameTitleChange: (title: string) => void;
  readonly onCommitRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onCancelRename: () => void;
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
  const isPinned = thread.pinnedAt != null;
  const isRegeneratingTitle = thread.titleRegeneration != null;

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

  const primaryTitle = projectLabel ?? thread.title;
  const idleThreadSubtitle =
    projectLabel !== null &&
    captainLine === null &&
    thread.title.trim().length > 0 &&
    thread.title !== projectLabel
      ? thread.title
      : null;

  const rowClassName = cn(
    "flex w-full cursor-pointer items-start gap-2.5 rounded-md px-(--sidebar-row-content-inset) py-1.5 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[thread-move-over]:bg-sidebar-row-selected data-[thread-move-over]:ring-2 data-[thread-move-over]:ring-inset data-[thread-move-over]:ring-ring",
    isActive && "bg-sidebar-row-selected",
  );

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "F2" && !isRenaming) {
      event.preventDefault();
      event.stopPropagation();
      onStartRename(threadRef, thread.title);
    }
  };

  const renameInput = (
    <ThreadRenameInput
      title={renamingTitle}
      onTitleChange={onRenameTitleChange}
      onCommit={() => onCommitRename(threadRef, renamingTitle)}
      onCancel={onCancelRename}
      className={projectLabel !== null ? "mt-0.5 text-xs" : undefined}
    />
  );

  const rowContent = (
    <>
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
          {isRenaming && projectLabel === null ? (
            renameInput
          ) : (
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground",
                projectLabel === null && isRegeneratingTitle && "opacity-70",
              )}
              dir={textDirection(primaryTitle)}
            >
              {primaryTitle}
            </span>
          )}
          {isPinned ? (
            <PinIcon
              aria-label={gt`Pinned`}
              className="size-3 shrink-0 text-sidebar-muted-foreground"
            />
          ) : null}
          {workingCount > 0 ? (
            <span className="shrink-0 rounded-full bg-sidebar-control-surface px-1.5 py-0.5 text-2xs font-medium text-sidebar-muted-foreground tabular-nums">
              {workingCount}
            </span>
          ) : null}
        </span>
        {isRenaming && projectLabel !== null ? (
          <span className="flex min-w-0">{renameInput}</span>
        ) : captainLine !== null ? (
          <span
            className={cn(
              "block truncate text-xs",
              statusDotKind === "attention"
                ? "text-warning-foreground"
                : "text-sidebar-muted-foreground",
            )}
            dir={textDirection(captainLine.text)}
          >
            {captainLine.text}
          </span>
        ) : idleThreadSubtitle !== null ? (
          <span
            className={cn(
              "block truncate text-xs text-sidebar-muted-foreground",
              isRegeneratingTitle && "opacity-70",
            )}
            dir={textDirection(idleThreadSubtitle)}
          >
            {idleThreadSubtitle}
          </span>
        ) : null}
        {thread.note ? (
          <span className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-sidebar-muted-foreground">
            <StickyNoteIcon aria-hidden className="size-3 shrink-0" />
            <span className="truncate" dir={textDirection(thread.note)}>
              {thread.note}
            </span>
          </span>
        ) : null}
      </span>
    </>
  );

  return (
    <li className="list-none">
      {isRenaming ? (
        <div
          data-sidebar-row={threadKey}
          aria-current={isActive ? "page" : undefined}
          onContextMenu={(event) => onContextMenu(thread, event)}
          className={rowClassName}
        >
          {rowContent}
        </div>
      ) : (
        <button
          type="button"
          data-sidebar-row={threadKey}
          aria-current={isActive ? "page" : undefined}
          onClick={() => onSelect(thread)}
          onKeyDown={handleKeyDown}
          onContextMenu={(event) => onContextMenu(thread, event)}
          className={rowClassName}
        >
          {rowContent}
        </button>
      )}
    </li>
  );
});

export function SidebarNewCaptainDialog({
  projectOptions,
  initialProjectKey,
  onCreate,
  onOpenLabs,
  onAddProject,
  onClose,
}: {
  readonly projectOptions: readonly SidebarCaptainProjectOption[];
  readonly initialProjectKey: string | null;
  readonly onCreate: (request: CreateCaptainRequest) => Promise<boolean>;
  readonly onOpenLabs: (environmentId: EnvironmentId) => void;
  readonly onAddProject: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const projectId = useId();
  const promptId = useId();

  const [selectedProjectKey, setSelectedProjectKey] = useState<string>(() => {
    if (
      initialProjectKey !== null &&
      projectOptions.some((option) => option.key === initialProjectKey)
    ) {
      return initialProjectKey;
    }

    return projectOptions[0]?.key ?? "";
  });
  const [avatar, setAvatar] = useState<SidebarBotAvatar>("engineer");
  const [prompt, setPrompt] = useState("");
  const [interactionMode, setInteractionMode] = useState<SidebarBotInteractionMode>("default");
  const [submitting, setSubmitting] = useState(false);

  const selectedProject =
    projectOptions.find((option) => option.key === selectedProjectKey) ?? projectOptions[0] ?? null;

  const canSubmit = !submitting && selectedProject !== null && selectedProject.captainModeEnabled;

  const handleSubmit = async () => {
    if (submitting || selectedProject === null || !selectedProject.captainModeEnabled) return;

    setSubmitting(true);
    const created = await onCreate({
      projectOption: selectedProject,
      avatar,
      prompt,
      interactionMode,
    }).catch(() => false);
    setSubmitting(false);

    if (created) onClose();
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
          <DialogTitle>
            <T>New bot</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Choose which project this bot runs in. Bots coordinate and delegate work across
              threads in that project.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            <div className="space-y-1.5">
              <label htmlFor={projectId} className="block text-xs font-medium text-foreground">
                <T>Project</T>
              </label>
              {projectOptions.length > 0 ? (
                <Select
                  value={selectedProject?.key ?? ""}
                  onValueChange={(value) => {
                    if (value !== null) setSelectedProjectKey(value);
                  }}
                >
                  <SelectTrigger id={projectId} aria-label={gt`Project`}>
                    <SelectValue>
                      {selectedProject ? (
                        <span className="flex min-w-0 items-center gap-1.5 truncate">
                          <bdi className="truncate" dir={textDirection(selectedProject.label)}>
                            {selectedProject.label}
                          </bdi>
                          {selectedProject.environmentLabel ? (
                            <bdi
                              className="shrink-0 text-xs text-muted-foreground"
                              dir={textDirection(selectedProject.environmentLabel)}
                            >
                              {selectedProject.environmentLabel}
                            </bdi>
                          ) : null}
                        </span>
                      ) : (
                        gt`Choose a project`
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {projectOptions.map((option) => (
                      <SelectItem key={option.key} value={option.key}>
                        <span className="flex min-w-0 items-center justify-between gap-2">
                          <bdi className="truncate" dir={textDirection(option.label)}>
                            {option.label}
                          </bdi>
                          {option.environmentLabel ? (
                            <bdi
                              className="shrink-0 text-xs text-muted-foreground"
                              dir={textDirection(option.environmentLabel)}
                            >
                              {option.environmentLabel}
                            </bdi>
                          ) : null}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 px-3 py-2 text-xs text-muted-foreground">
                  <span>
                    <T>No projects yet</T>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      onClose();
                      onAddProject();
                    }}
                  >
                    <T>Add project</T>
                  </Button>
                </div>
              )}
              {selectedProject !== null && !selectedProject.captainModeEnabled ? (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
                  <span>
                    <T>Captain mode is turned off on this server. Turn it on in Labs settings.</T>
                  </span>
                  <span className="shrink-0">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        onClose();
                        onOpenLabs(selectedProject.environmentId);
                      }}
                    >
                      <T>Open Labs</T>
                    </Button>
                  </span>
                </div>
              ) : null}
            </div>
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
                <T>Role or instructions (optional)</T>
              </label>
              <Textarea
                id={promptId}
                rows={3}
                placeholder={gt`Optional role, focus, or starter instructions for this bot…`}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter>
          <div className="ms-auto flex items-center gap-2">
            <Button variant="outline" onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" form={formId} disabled={!canSubmit}>
              <T>Create bot</T>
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
  projectDisplayNameByKey,
  scratchProjectKeys,
  routeThreadKey,
  renamingThreadKey,
  renamingTitle,
  disabled,
  onRequestNewCaptain,
  onSelectCaptain,
  onStartRename,
  onRenameTitleChange,
  onCommitRename,
  onCancelRename,
  onCaptainContextMenu,
}: {
  readonly captainThreads: readonly EnvironmentThreadShell[];
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly scratchProjectKeys: ReadonlySet<string>;
  readonly routeThreadKey: string | null;
  readonly renamingThreadKey: string | null;
  readonly renamingTitle: string;
  readonly disabled: boolean;
  readonly onRequestNewCaptain: () => void;
  readonly onSelectCaptain: (thread: EnvironmentThreadShell) => void;
  readonly onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onRenameTitleChange: (title: string) => void;
  readonly onCommitRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onCancelRename: () => void;
  readonly onCaptainContextMenu: (
    thread: EnvironmentThreadShell,
    event: ReactMouseEvent<HTMLElement>,
  ) => void;
}) {
  const gt = useGT();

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
              aria-label={gt`New bot`}
              disabled={disabled}
              onClick={onRequestNewCaptain}
              className="flex size-5 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground opacity-60 transition-opacity outline-none group-hover/bots-header:opacity-100 hover:bg-sidebar-row-hover hover:text-sidebar-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-30"
            />
          }
          label={gt`New bot`}
        >
          <PlusIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      </div>
      {!collapsed ? (
        captainThreads.length > 0 ? (
          <ul aria-label={gt`Active bots`} className="flex flex-col gap-px">
            {captainThreads.map((thread) => {
              const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
              const projectKey = `${thread.environmentId}:${thread.projectId}`;
              const projectLabel = scratchProjectKeys.has(projectKey)
                ? null
                : (projectDisplayNameByKey.get(projectKey) ?? null);

              return (
                <SidebarCaptainRow
                  key={threadKey}
                  thread={thread}
                  avatar={avatarsByThreadKey[threadKey] ?? "engineer"}
                  projectLabel={projectLabel}
                  isActive={routeThreadKey === threadKey}
                  isRenaming={renamingThreadKey === threadKey}
                  renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                  onSelect={onSelectCaptain}
                  onStartRename={onStartRename}
                  onRenameTitleChange={onRenameTitleChange}
                  onCommitRename={onCommitRename}
                  onCancelRename={onCancelRename}
                  onContextMenu={onCaptainContextMenu}
                />
              );
            })}
          </ul>
        ) : (
          <button
            type="button"
            disabled={disabled}
            onClick={onRequestNewCaptain}
            className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-(--sidebar-row-content-inset) text-left text-xs font-medium text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
          >
            <PlusIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">
              <T>New bot</T>
            </span>
          </button>
        )
      ) : null}
    </section>
  );
});
