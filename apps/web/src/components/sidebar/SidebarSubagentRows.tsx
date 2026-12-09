import * as Match from "effect/Match";
import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isSubagentParentOpen,
  resolveNestedRouteRowKey,
  routeActiveTokens,
  shownSubagentChildren,
  subagentAncestorKeys,
  subagentParentState,
  subagentRouteKey,
  toggleSubagentParent,
  type SubagentTree,
  type SubagentTreeNode,
} from "@t3tools/client-runtime/state/subagent-tree";
import { threadFamilyRead, type ThreadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { Atom } from "effect/reactivity";
import { part, plural, useGT } from "gt-react";
import { BotIcon } from "lucide-react";
import {
  memo,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

import { cn } from "~/lib/utils";
import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useQuietThreadShell, useSubagentTree } from "../../state/entities";
import { threadFamilies } from "../../state/threads";
import {
  SidebarStatusDot,
  sidebarTreeIndent,
  useHiddenThreadsDot,
} from "./SidebarProjectFolderHeader";
import { RelativeTimeLabel, SubagentsChevron } from "./SidebarThreadRow";
import { useExpandedSubagentParents } from "./sidebarViewFilter";

type RevealRef = (row: HTMLElement, threadKey: string) => (() => void) | undefined;

const EMPTY_FOLDED: ReadonlyMap<string, ReadonlySet<string>> = new Map();
const EMPTY_KEYS: ReadonlySet<string> = new Set();

const familyParentRefs = (familyKeys: string) =>
  familyKeys === ""
    ? []
    : familyKeys.split("\n").flatMap((key) => {
        const ref = parseScopedThreadKey(key);

        return ref === null ? [] : [{ key, ref }];
      });

/** Read status per family parent; keyed by the newline-joined parent keys. */
const familyReadsAtom = Atom.family((familyKeys: string) =>
  Atom.make(
    (get) =>
      new Map(
        familyParentRefs(familyKeys).map(({ key, ref }) => [
          key,
          threadFamilyRead(get(threadFamilies.familyAtom(ref.environmentId, ref.threadId))),
        ]),
      ),
  ),
);

export interface SubagentNesting {
  readonly tree: SubagentTree;
  /** The row that shows the open route: a nested subagent row when its parents are open. */
  readonly activeRowKey: string | null;
  /** The route thread and its nesting ancestors. */
  readonly routeChain: ReadonlySet<string>;
  readonly showAll: ReadonlySet<string>;
  /** Undefined for a thread with no subagents, including one whose count proved stale. */
  readonly openState: (threadKey: string) => boolean | undefined;
  /** Set only for an open parent whose children the server counts but may not have sent. */
  readonly familyRead: (threadKey: string) => ThreadFamilyRead | undefined;
  readonly toggle: (threadKey: string) => void;
  readonly expandAll: (threadKey: string) => void;
}

/** Fold state for every parent: hand-opened keys per device, hand folds and "show more" per session. */
export function useSubagentNesting(
  routeThreadKey: string | null,
  listedRowKey: string | null,
): SubagentNesting {
  const tree = useSubagentTree();
  const routeKey = subagentRouteKey(routeThreadKey, tree);
  const [expanded, setExpanded] = useExpandedSubagentParents();
  const [folded, setFolded] = useState(EMPTY_FOLDED);
  const [showAll, setShowAll] = useState(EMPTY_KEYS);
  const routeTokens = routeActiveTokens(routeKey, tree);

  const tokensOf = (key: string) => {
    const tokens = tree.activeTokensByParent.get(key) ?? [];
    const routeToken = routeTokens.get(key);

    return routeToken === undefined ? tokens : [...tokens, routeToken];
  };

  const isOpen = (key: string) =>
    isSubagentParentOpen({
      handOpen: expanded.includes(key),
      activeTokens: tokensOf(key),
      foldedTokens: folded.get(key),
    });

  // Only the open rule picks family parents, never family state, so a read can't fold or open one.
  // Parents with loaded children read too: a resumed shell cache can hold children without the count.
  const familyKeys = [...new Set([...tree.countedParents.keys(), ...tree.childrenByParent.keys()])]
    .filter(isOpen)
    .join("\n");

  const familyReads = useAtomValue(familyReadsAtom(familyKeys));

  const mounted = useRef(new Map<string, () => void>());

  // Mounts only parents that just opened and releases only those that closed, so opening one
  // parent never drops another's merged rows for a render.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds each open counted parent's family in the thread family registry while it stays open
  useEffect(() => {
    const next = familyParentRefs(familyKeys);
    const keep = new Set(next.map(({ key }) => key));

    for (const [key, release] of mounted.current) {
      if (keep.has(key)) continue;
      release();
      mounted.current.delete(key);
    }

    for (const { key, ref } of next) {
      if (mounted.current.has(key)) continue;
      mounted.current.set(
        key,
        threadFamilies.mount(appAtomRegistry, ref.environmentId, ref.threadId),
      );
    }
  }, [familyKeys]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases every family mount when the sidebar unmounts
  useEffect(() => {
    const families = mounted.current;

    return () => {
      for (const release of families.values()) release();
      families.clear();
    };
  }, []);

  const toggle = useStableCallback((key: string) => {
    const next = toggleSubagentParent({ expanded, folded }, key, tokensOf(key), isOpen(key));
    setExpanded([...next.expanded]);
    setFolded(next.folded);
  });

  const expandAll = useStableCallback((key: string) =>
    setShowAll((current) => new Set([...current, key])),
  );

  return {
    tree,
    activeRowKey: resolveNestedRouteRowKey(routeKey, listedRowKey, tree),
    routeChain:
      routeKey === null ? EMPTY_KEYS : new Set([routeKey, ...subagentAncestorKeys(routeKey, tree)]),
    showAll,
    openState: (key) =>
      Match.value(subagentParentState(tree, key, familyReads.get(key))).pipe(
        Match.when("none", () => undefined),
        Match.orElse(() => isOpen(key)),
      ),
    familyRead: (key) => familyReads.get(key),
    toggle,
    expandAll,
  };
}

/**
 * A parent's subagent rows, emitted as siblings after its row. Under a folded parent only the
 * open thread's chain shows, without chevrons, down to the open subagent.
 */
export function renderSubagentRows(input: {
  readonly parentKey: string;
  readonly nesting: SubagentNesting;
  /** Indent steps of the parent row. */
  readonly depth: number;
  readonly onOpen: (threadRef: ScopedThreadRef) => void;
  readonly revealRef: RevealRef;
  /** The route reveal waits on the listed row's key, which the nested row stands in for. */
  readonly revealKey: string | null;
  /** Set under a folded ancestor. */
  readonly chainOnly?: boolean;
}): ReactNode[] {
  const { parentKey, nesting } = input;
  const children = nesting.tree.childrenByParent.get(parentKey) ?? [];
  const familyRead = nesting.familyRead(parentKey);

  if (children.length === 0 && familyRead === undefined) return [];
  const routeChild = children.find((child) => nesting.routeChain.has(child.key));

  const chainOnly = input.chainOnly === true || nesting.openState(parentKey) !== true;

  const { shown, hiddenCount } = !chainOnly
    ? shownSubagentChildren(children, {
        showAll: nesting.showAll.has(parentKey),
        keepKey: routeChild?.key ?? null,
      })
    : { shown: routeChild === undefined ? [] : [routeChild], hiddenCount: 0 };

  const depth = input.depth + 1;
  const rows: ReactNode[] = [];

  for (const child of shown) {
    const isActive = nesting.activeRowKey === child.key;

    rows.push(
      <SidebarSubagentRow
        key={child.key}
        node={child}
        parentKey={parentKey}
        depth={depth}
        isActive={isActive}
        open={chainOnly ? undefined : nesting.openState(child.key)}
        onToggle={nesting.toggle}
        onOpen={input.onOpen}
        revealRef={isActive ? input.revealRef : undefined}
        revealKey={input.revealKey}
      />,
      ...renderSubagentRows({ ...input, parentKey: child.key, depth, chainOnly }),
    );
  }

  if (hiddenCount > 0) {
    rows.push(
      <SubagentShowMoreRow
        key={`${parentKey}:subagents-more`}
        parentKey={parentKey}
        depth={depth}
        hiddenCount={hiddenCount}
        onShowAll={nesting.expandAll}
      />,
    );
  }

  const parentRef = nesting.tree.countedParents.get(parentKey);

  if (!chainOnly && parentRef !== undefined && familyRead !== undefined) {
    if (familyRead === "pending") {
      rows.push(<SubagentLoadingRow key={`${parentKey}:subagents-loading`} depth={depth} />);
    } else if (familyRead === "failed") {
      rows.push(
        <SubagentLoadFailedRow
          key={`${parentKey}:subagents-failed`}
          parentRef={parentRef}
          depth={depth}
        />,
      );
    }
  }

  return rows;
}

const SidebarSubagentRow = memo(function SidebarSubagentRow(props: {
  node: SubagentTreeNode;
  parentKey: string;
  depth: number;
  isActive: boolean;
  open: boolean | undefined;
  onToggle: (threadKey: string) => void;
  onOpen: (threadRef: ScopedThreadRef) => void;
  revealRef: RevealRef | undefined;
  revealKey: string | null;
}) {
  const { node, revealRef, revealKey } = props;
  const thread = useQuietThreadShell(node.ref);
  const rolledUpDot = useHiddenThreadsDot(thread === null ? [] : [thread]);

  const dot = Match.value(node.activity).pipe(
    Match.when("waiting", () => "attention" as const),
    Match.when("running", () => "working" as const),
    Match.orElse(() => rolledUpDot),
  );

  if (thread === null) return null;

  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;

    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    props.onOpen(node.ref);
  };

  return (
    <li className="flex list-none items-center gap-0.5" style={sidebarTreeIndent(props.depth)}>
      {props.open === undefined ? (
        <span aria-hidden className="size-5 shrink-0" />
      ) : (
        <SubagentsChevron
          open={props.open}
          actionFor={node.key}
          onToggle={() => props.onToggle(node.key)}
        />
      )}
      <div
        ref={
          revealRef === undefined || revealKey === null
            ? undefined
            : (row) => (row === null ? undefined : revealRef(row, revealKey))
        }
        role="button"
        tabIndex={0}
        data-sidebar-row={node.key}
        data-sidebar-parent={props.parentKey}
        data-testid="sidebar-row-subagent"
        aria-label={thread.title}
        aria-current={props.isActive ? "page" : undefined}
        onClick={(event: ReactMouseEvent) => {
          event.preventDefault();
          props.onOpen(node.ref);
        }}
        onKeyDown={handleKeyDown}
        className={cn(
          "flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 text-sm outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <span className="relative inline-flex shrink-0 items-center">
          <BotIcon aria-hidden className="size-3.5 text-icon-muted" />
          {dot === null ? null : (
            <SidebarStatusDot dot={dot} className="absolute -top-0.5 -right-0.5" />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{thread.title}</span>
        <span className="shrink-0 text-secondary-label text-xs tabular-nums">
          <RelativeTimeLabel timestamp={node.lastActivityAt} />
        </span>
      </div>
    </li>
  );
});

function SubagentShowMoreRow(props: {
  parentKey: string;
  depth: number;
  hiddenCount: number;
  onShowAll: (parentKey: string) => void;
}) {
  const gt = useGT();

  return (
    <li className="list-none" style={sidebarTreeIndent(props.depth)}>
      <button
        type="button"
        data-sidebar-row={`${props.parentKey}:subagents-more`}
        data-sidebar-parent={props.parentKey}
        onClick={() => props.onShowAll(props.parentKey)}
        className="flex h-7 w-full cursor-pointer items-center gap-2 rounded-md ps-6 pe-2 text-left text-sidebar-muted-foreground text-xs outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {gt`${plural(
          { count: props.hiddenCount },
          {
            one: part`Show ${{ count: props.hiddenCount }} more`,
            other: part`Show ${{ count: props.hiddenCount }} more`,
          },
        )}`}
      </button>
    </li>
  );
}

function SubagentLoadingRow(props: { depth: number }) {
  const gt = useGT();

  return (
    <li
      className="flex h-7 list-none items-center ps-6 pe-2 text-sidebar-muted-foreground text-xs"
      style={sidebarTreeIndent(props.depth)}
    >
      {gt`Loading subagents…`}
    </li>
  );
}

function SubagentLoadFailedRow(props: { parentRef: ScopedThreadRef; depth: number }) {
  const gt = useGT();

  return (
    <li
      className="flex h-7 list-none items-center gap-2 ps-6 pe-2 text-sidebar-muted-foreground text-xs"
      style={sidebarTreeIndent(props.depth)}
    >
      <span className="min-w-0 truncate">{gt`Couldn't load subagents`}</span>
      <button
        type="button"
        onClick={() =>
          threadFamilies.refresh(
            appAtomRegistry,
            props.parentRef.environmentId,
            props.parentRef.threadId,
          )
        }
        className="shrink-0 cursor-pointer rounded-sm px-1 text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {gt`Retry`}
      </button>
    </li>
  );
}
