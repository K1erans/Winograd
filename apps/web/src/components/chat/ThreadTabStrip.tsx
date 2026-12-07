import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
  useEffect,
  useRef,
} from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { isSettleAdvancing } from "../../settleAndAdvance";
import {
  rememberSettledThreadTab,
  threadTabAfterClose,
  threadTabsAfterSettle,
  useThreadTabKeys,
} from "../../threadTabs";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface TabEntry {
  readonly key: string;
  readonly title: string;
  readonly project: ProjectFaviconProject | null;
}

const DRAFT_TAB_KEY = "draft";

const TAB_CLASS_NAME =
  "group/thread-tab relative flex min-w-24 max-w-56 flex-1 items-center gap-2 rounded-md ps-2.5 pe-7";

// The shown tab runs down over the frame's top border so the two read as one surface.
const ACTIVE_TAB_CLASS_NAME =
  "z-10 mt-1.5 -mb-px min-w-40 self-stretch rounded-b-none rounded-t-xl border border-b-0 border-foreground/25 bg-background pb-1.5 text-foreground";

export const THREAD_TAB_TITLE_CLASS_NAME = "min-w-0 flex-1 truncate text-left text-sm";

// Keeps the shown tab in view as tabs open and the header resizes. Scrolls only the tab list;
// scrollIntoView would also scroll the clipped chat column.
function keepTabInView(tab: HTMLElement | null) {
  const list = tab?.parentElement;

  if (!tab || !list) return;

  return observeResize(list, () => {
    const tabBox = tab.getBoundingClientRect();
    const listBox = list.getBoundingClientRect();

    if (tabBox.left < listBox.left) list.scrollLeft -= listBox.left - tabBox.left;
    else if (tabBox.right > listBox.right) list.scrollLeft += tabBox.right - listBox.right;
  });
}

// Mouse wheels only scroll vertically, which this list cannot.
function scrollTabsWithWheel(event: ReactWheelEvent<HTMLElement>) {
  if (event.deltaX !== 0 || event.deltaY === 0) return;
  event.currentTarget.scrollLeft += event.deltaY;
}

/**
 * Tabs for the threads opened on this device, as pills in the thread header. The shown thread
 * always has a tab; a draft gets one until it is sent and becomes a thread. The header renders
 * the shown tab's title, which carries the thread menu and rename.
 */
export function ThreadTabStrip(props: {
  /** The shown thread's scoped key, or null for a draft. */
  activeKey: string | null;
  activeTitle: string;
  activeProject: ProjectFaviconProject | null;
  activeTitleContent: ReactNode;
  onActiveContextMenu?: ((event: ReactMouseEvent) => void) | undefined;
  onNewThread: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [storedKeys, setStoredKeys] = useThreadTabKeys();
  const shells = useVisibleThreadShells();
  const projects = useProjects();

  const shellByKey = new Map(
    shells.map(
      (shell) => [scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)), shell] as const,
    ),
  );

  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
  );

  const active: TabEntry = {
    key: props.activeKey ?? DRAFT_TAB_KEY,
    title: props.activeTitle,
    project: props.activeProject,
  };

  const isSettled = (key: string) => shellByKey.get(key)?.settledOverride === "settled";

  // Archived, deleted or settled threads drop out; the shown thread stays even when its shell is hidden.
  const tabs = storedKeys.flatMap((key): TabEntry[] => {
    if (key === active.key) return [active];
    const shell = shellByKey.get(key);

    if (!shell || isSettled(key)) return [];

    return [
      {
        key,
        title: shell.title,
        project: shell.projectId
          ? (projectByKey.get(`${shell.environmentId}:${shell.projectId}`) ?? null)
          : null,
      },
    ];
  });

  if (!tabs.some((tab) => tab.key === active.key)) tabs.push(active);

  const openTab = (key: string) => {
    const ref = parseScopedThreadKey(key);

    if (ref === null) return;
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };

  const closeTab = (key: string) => {
    setStoredKeys((keys) => keys.filter((stored) => stored !== key));

    if (key !== active.key) return;

    const next = threadTabAfterClose(
      tabs.map((tab) => tab.key),
      key,
    );

    // With no tab left, the index starts a fresh draft.
    if (next === null || next === DRAFT_TAB_KEY) void navigate({ to: "/" });
    else openTab(next);
  };

  // Null until the shown thread's shell loads, so a cold start on a settled thread is no transition.
  const shownShell = shellByKey.get(active.key);
  const shownSettled = shownShell ? shownShell.settledOverride === "settled" : null;
  const lastShown = useRef<{ readonly key: string; readonly settled: boolean | null } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- settles arrive from any client or the server; closing their tabs writes localStorage and may navigate
  useEffect(() => {
    const previous = lastShown.current;
    lastShown.current = { key: active.key, settled: shownSettled };

    const shownJustSettled =
      shownSettled === true && previous?.key === active.key && previous.settled === false;

    const remaining = threadTabsAfterSettle(storedKeys, {
      isSettled,
      shownKey: active.key,
      shownJustSettled,
    });

    if (remaining !== storedKeys) {
      storedKeys.forEach((key, index) => {
        if (!remaining.includes(key)) rememberSettledThreadTab(key, index);
      });
      setStoredKeys(remaining);
    }

    if (shownJustSettled && !isSettleAdvancing(active.key)) closeTab(active.key);
  }, [storedKeys, isSettled, active.key, shownSettled, setStoredKeys, closeTab]);

  const closeOnMiddleClick = (key: string) => (event: ReactMouseEvent) => {
    if (event.button !== 1) return;
    event.preventDefault();
    closeTab(key);
  };

  return (
    <div
      data-testid="thread-tab-strip"
      className="flex min-w-0 flex-1 items-center gap-1 self-stretch"
    >
      <div
        role="tablist"
        aria-label={gt`Open threads`}
        onWheel={scrollTabsWithWheel}
        // The padding keeps the shown tab's overlap onto the frame border inside the scroll clip.
        className="-mb-px flex min-w-0 flex-1 items-end gap-1 self-stretch overflow-x-auto pb-px [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab, index) => {
          const selected = tab.key === active.key;

          const favicon = tab.project ? (
            <ProjectFavicon project={tab.project} className="size-4 shrink-0" />
          ) : null;

          return (
            <div
              key={tab.key}
              ref={selected ? keepTabInView : undefined}
              data-thread-tab={tab.key}
              role={selected ? "tab" : undefined}
              aria-selected={selected ? true : undefined}
              data-joins-frame-corner={selected && index === 0 ? "" : undefined}
              onAuxClick={closeOnMiddleClick(tab.key)}
              onContextMenu={selected ? props.onActiveContextMenu : undefined}
              className={cn(
                TAB_CLASS_NAME,
                selected
                  ? ACTIVE_TAB_CLASS_NAME
                  : "mb-1.5 h-8 text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              {selected ? (
                <>
                  {favicon}
                  {props.activeTitleContent}
                </>
              ) : (
                <SharedTooltipTrigger
                  label={tab.title}
                  render={
                    <button
                      type="button"
                      role="tab"
                      aria-selected={false}
                      onClick={() => openTab(tab.key)}
                      className="absolute inset-0 flex cursor-pointer items-center gap-2 rounded-md ps-2.5 pe-7 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                >
                  {favicon}
                  <span className={THREAD_TAB_TITLE_CLASS_NAME}>{tab.title}</span>
                </SharedTooltipTrigger>
              )}
              <button
                type="button"
                aria-label={gt`Close ${{ title: tab.title }}`}
                onClick={() => closeTab(tab.key)}
                className={cn(
                  "absolute end-1.5 grid size-5 cursor-pointer place-items-center rounded-sm text-muted-foreground outline-none hover:bg-background/60 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:opacity-100",
                  selected ? "opacity-100" : "opacity-0 group-hover/thread-tab:opacity-100",
                )}
              >
                <XIcon aria-hidden className="size-3.5" />
              </button>
            </div>
          );
        })}
      </div>
      <SharedTooltipTrigger
        label={gt`New thread`}
        render={
          <button
            type="button"
            aria-label={gt`New thread`}
            onClick={props.onNewThread}
            className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <PlusIcon aria-hidden className="size-4" />
      </SharedTooltipTrigger>
    </div>
  );
}
