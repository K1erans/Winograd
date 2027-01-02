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
} from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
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
  "group/thread-tab relative flex h-7.5 min-w-0 max-w-56 shrink-0 items-center rounded-lg border [-webkit-app-region:no-drag] transition-[background-color,border-color,color] duration-150";

const ACTIVE_TAB_CLASS_NAME =
  "min-w-28 gap-1.5 ps-2.5 pe-7 border-thread-tab-active-border bg-thread-tab-active text-foreground shadow-xs/5 dark:shadow-none";

const INACTIVE_TAB_CLASS_NAME =
  "border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground";

const TAB_SCROLL_SLACK_PX = 12;

export const THREAD_TAB_TITLE_CLASS_NAME = "min-w-0 truncate text-left text-sm";

function updateTabListFade(list: HTMLElement) {
  const canScrollLeft = list.scrollLeft > 1;
  const canScrollRight = list.scrollLeft + list.clientWidth < list.scrollWidth - 1;

  const fade =
    canScrollLeft && canScrollRight
      ? "both"
      : canScrollLeft
        ? "left"
        : canScrollRight
          ? "right"
          : null;

  if (fade === null) delete list.dataset.fade;
  else list.dataset.fade = fade;
}

// Keeps the shown tab in view as tabs open and the header resizes. Scrolls only the tab list;
// scrollIntoView would also scroll the clipped chat column.
function keepTabInView(tab: HTMLElement | null) {
  const list = tab?.parentElement;

  if (!tab || !list) return;

  return observeResize(list, () => {
    const tabBox = tab.getBoundingClientRect();
    const listBox = list.getBoundingClientRect();

    if (tabBox.left - TAB_SCROLL_SLACK_PX < listBox.left) {
      list.scrollLeft -= listBox.left - (tabBox.left - TAB_SCROLL_SLACK_PX);
    } else if (tabBox.right + TAB_SCROLL_SLACK_PX > listBox.right) {
      list.scrollLeft += tabBox.right + TAB_SCROLL_SLACK_PX - listBox.right;
    }

    updateTabListFade(list);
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
  onNewThread?: (() => void) | undefined;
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- settles arrive from any client or the server; closing their tabs writes localStorage
  useEffect(() => {
    const remaining = threadTabsAfterSettle(storedKeys, { isSettled, shownKey: active.key });

    if (remaining !== storedKeys) {
      storedKeys.forEach((key, index) => {
        if (!remaining.includes(key)) rememberSettledThreadTab(key, index);
      });
      setStoredKeys(remaining);
    }
  }, [storedKeys, isSettled, active.key, setStoredKeys]);

  const closeOnMiddleClick = (key: string) => (event: ReactMouseEvent) => {
    if (event.button !== 1) return;
    event.preventDefault();
    closeTab(key);
  };

  const tabCount = tabs.length;

  const observeTabListFade = (list: HTMLDivElement | null) => {
    if (!list) return;
    void tabCount;
    updateTabListFade(list);

    return observeResize(list, () => updateTabListFade(list));
  };

  return (
    <div data-testid="thread-tab-strip" className="flex min-w-0 flex-1 items-center">
      <div
        ref={observeTabListFade}
        role="tablist"
        aria-label={gt`Open threads`}
        onWheel={scrollTabsWithWheel}
        onScroll={(event) => updateTabListFade(event.currentTarget)}
        className="flex min-w-0 max-w-full items-center gap-1.5 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden data-[fade=both]:[mask-image:linear-gradient(to_right,transparent,#000_24px,#000_calc(100%-24px),transparent)] data-[fade=left]:[mask-image:linear-gradient(to_right,transparent,#000_24px)] data-[fade=right]:[mask-image:linear-gradient(to_right,#000_calc(100%-24px),transparent)]"
      >
        {tabs.map((tab) => {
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
              onAuxClick={closeOnMiddleClick(tab.key)}
              onContextMenu={selected ? props.onActiveContextMenu : undefined}
              className={cn(
                TAB_CLASS_NAME,
                selected ? ACTIVE_TAB_CLASS_NAME : INACTIVE_TAB_CLASS_NAME,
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
                      className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg ps-2.5 pe-7 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
                  "absolute end-1 top-1/2 grid size-5 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-muted-foreground outline-none transition-[background-color,color,opacity] hover:bg-foreground/10 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:opacity-100",
                  selected
                    ? "opacity-70 hover:opacity-100"
                    : "opacity-0 group-hover/thread-tab:opacity-80 hover:opacity-100",
                )}
              >
                <XIcon aria-hidden className="size-3.5" />
              </button>
            </div>
          );
        })}
      </div>
      {props.onNewThread ? (
        <SharedTooltipTrigger
          label={gt`New thread`}
          render={
            <button
              type="button"
              aria-label={gt`New thread`}
              onClick={props.onNewThread}
              className="ms-1.5 grid size-7 shrink-0 self-center cursor-pointer place-items-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <PlusIcon aria-hidden className="size-4" />
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}
