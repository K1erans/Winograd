import {
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { scopedThreadKey } from "../environment/scoped.ts";
import { threadKey } from "./entities.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  buildSubagentTree,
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
} from "./subagentTree.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

const key = (threadId: string, environmentId = local) =>
  scopedThreadKey({ environmentId, threadId: ThreadId.make(threadId) });

// delegatedUnderParent holds entity keys, not the row keys the tree speaks.
const delegatedKey = (threadId: string, environmentId = local) =>
  threadKey({ environmentId, threadId: ThreadId.make(threadId) });

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-06-20T00:${String(minute).padStart(2, "0")}:00.000Z`);

function shell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> & { readonly parent?: string } = {},
): OrchestrationV2ThreadShell {
  const { parent, ...rest } = overrides;

  return {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    createdAt: at(0),
    lineage: {
      rootThreadId: ThreadId.make("root"),
      parentThreadId: parent === undefined ? null : ThreadId.make(parent),
      relationshipToParent: parent === undefined ? null : "subagent",
    },
    ...rest,
  };
}

const running = (runId: string): Partial<OrchestrationV2ThreadShell> => ({
  status: "running",
  activeRunId: RunId.make(runId),
  latestRunId: RunId.make(runId),
});

const asking = (requestId: string) => ({
  id: RuntimeRequestId.make(requestId),
  kind: "command" as const,
  createdAt: at(0),
});

const build = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  delegated: ReadonlySet<string> = new Set(),
  environmentId = local,
) =>
  buildSubagentTree(
    threads.map((thread) => ({ environmentId, thread })),
    delegated,
  );

const childKeys = (tree: SubagentTree, parent: string) =>
  tree.childrenByParent.get(parent)?.map((node) => node.key);

describe("buildSubagentTree", () => {
  it("marks provider-native subagents running when their parent lists them", () => {
    const tree = build([
      shell("root", {
        ...running("r1"),
        runningSubagentCount: 1,
        runningSubagentThreadIds: [ThreadId.make("native-a")],
      }),
      shell("native-a", { parent: "root", createdAt: at(1) }),
      shell("native-b", { parent: "root", createdAt: at(2) }),
    ]);

    expect(tree.childrenByParent.get(key("root"))?.map((n) => [n.key, n.activity])).toEqual([
      [key("native-a"), "running"],
      [key("native-b"), "finished"],
    ]);
    expect(tree.activeTokensByParent.get(key("root"))).toEqual([`${key("native-a")}:run:native`]);
  });

  it("opens a parent whose older server only counts its running subagents", () => {
    const tree = build([
      shell("root", { ...running("r1"), runningSubagentCount: 2 }),
      shell("native-a", { parent: "root" }),
    ]);

    expect(tree.childrenByParent.get(key("root"))?.[0]?.activity).toBe("finished");
    expect(tree.activeTokensByParent.get(key("root"))).toEqual([`${key("root")}:subagents:r1`]);
  });

  it("counts a task in an offline environment as finished", () => {
    const tree = buildSubagentTree(
      [
        { environmentId: local, thread: shell("root") },
        {
          environmentId: remote,
          stale: true,
          thread: shell("task", {
            ...running("r1"),
            delegatedFrom: { environmentId: local, threadId: ThreadId.make("root"), title: "" },
          }),
        },
      ],
      new Set([delegatedKey("task", remote)]),
    );

    expect(tree.childrenByParent.get(key("root"))?.[0]?.activity).toBe("finished");
    expect(tree.activeTokensByParent.size).toBe(0);
  });

  it("maps a side chat of a subagent to that subagent's row", () => {
    const tree = build([
      shell("root"),
      shell("sub", { parent: "root" }),
      shell("side", {
        lineage: {
          rootThreadId: ThreadId.make("root"),
          parentThreadId: ThreadId.make("sub"),
          relationshipToParent: null,
          sideChat: true,
        },
      }),
      shell("root-side", {
        lineage: {
          rootThreadId: ThreadId.make("root"),
          parentThreadId: ThreadId.make("root"),
          relationshipToParent: null,
          sideChat: true,
        },
      }),
    ]);

    expect(subagentRouteKey(key("side"), tree)).toBe(key("sub"));
    expect(subagentRouteKey(key("sub"), tree)).toBe(key("sub"));
    expect(subagentRouteKey(key("root-side"), tree)).toBe(key("root-side"));
    expect(subagentRouteKey(null, tree)).toBeNull();
  });

  it("nests subagents and delegated tasks, leaving side chats, workflow steps, forks and archived children out", () => {
    const sideChatLineage = {
      rootThreadId: ThreadId.make("root"),
      parentThreadId: ThreadId.make("root"),
      relationshipToParent: "subagent" as const,
    };

    const tree = buildSubagentTree(
      [
        { environmentId: local, thread: shell("root") },
        { environmentId: local, thread: shell("sub", { parent: "root" }) },
        {
          environmentId: local,
          thread: shell("side", { lineage: { ...sideChatLineage, sideChat: true } }),
        },
        {
          environmentId: local,
          thread: shell("step", { lineage: { ...sideChatLineage, workflowStep: true } }),
        },
        {
          environmentId: local,
          thread: shell("fork", {
            lineage: { ...sideChatLineage, relationshipToParent: "fork" },
          }),
        },
        {
          environmentId: local,
          thread: shell("gone", { parent: "root", archivedAt: at(1) }),
        },
        { environmentId: local, thread: shell("orphan", { parent: "gone" }) },
        {
          environmentId: remote,
          thread: shell("task", {
            delegatedFrom: { environmentId: local, threadId: ThreadId.make("root"), title: "" },
          }),
        },
        {
          environmentId: remote,
          thread: shell("unlisted-parent", {
            delegatedFrom: { environmentId: local, threadId: ThreadId.make("root"), title: "" },
          }),
        },
      ],
      new Set([delegatedKey("task", remote)]),
    );

    expect(new Set(childKeys(tree, key("root")))).toEqual(
      new Set([key("sub"), key("task", remote)]),
    );
    expect([...tree.parentByChild.keys()].toSorted()).toEqual(
      [key("sub"), key("task", remote)].toSorted(),
    );
    expect(tree.childrenByParent.get(key("task", remote))).toBeUndefined();
  });

  it("orders waiting, running, finished, newest first, and reports each child's activity", () => {
    const tree = build([
      shell("old-done", { parent: "p", latestRunCompletedAt: at(1) }),
      shell("new-done", { parent: "p", latestRunCompletedAt: at(9) }),
      shell("old-run", { parent: "p", ...running("r1"), latestRunStartedAt: at(2) }),
      shell("new-run", { parent: "p", ...running("r2"), latestRunStartedAt: at(8) }),
      shell("ask", {
        parent: "p",
        ...running("r3"),
        latestRunStartedAt: at(0),
        pendingRuntimeRequest: asking("q"),
      }),
      shell("stale-ask", { parent: "p", pendingRuntimeRequest: asking("old") }),
    ]);

    const children = tree.childrenByParent.get(key("p")) ?? [];

    expect(children.map((node) => [node.ref.threadId, node.activity])).toEqual([
      ["ask", "waiting"],
      ["new-run", "running"],
      ["old-run", "running"],
      ["new-done", "finished"],
      ["old-done", "finished"],
      ["stale-ask", "finished"],
    ]);
    expect(children[3]?.lastActivityAt).toBe("2026-06-20T00:09:00.000Z");
  });

  it("rolls every descendant's tokens up to each ancestor", () => {
    const tree = build([
      shell("child", { parent: "root", ...running("r1") }),
      shell("grandchild", {
        parent: "child",
        ...running("r2"),
        pendingRuntimeRequest: asking("q"),
      }),
      shell("done", { parent: "child" }),
    ]);

    const grandchildTokens = [`${key("grandchild")}:run:r2`, `${key("grandchild")}:request:q`];

    expect(tree.activeTokensByParent.get(key("child"))).toEqual(grandchildTokens);
    expect(new Set(tree.activeTokensByParent.get(key("root")))).toEqual(
      new Set([`${key("child")}:run:r1`, ...grandchildTokens]),
    );
    expect(tree.activeTokensByParent.has(key("grandchild"))).toBe(false);
  });

  it("leaves out a parent cycle, so ancestor walks end", () => {
    const tree = build([shell("a", { parent: "b" }), shell("b", { parent: "a" })]);

    expect(tree.parentByChild.size).toBe(0);
    expect(subagentAncestorKeys(key("a"), tree)).toEqual([]);

    const looped: SubagentTree = {
      ...tree,
      parentByChild: new Map([
        [key("a"), key("b")],
        [key("b"), key("a")],
      ]),
    };

    expect(subagentAncestorKeys(key("a"), looped)).toEqual([key("b")]);
  });
});

describe("folding", () => {
  it.each([
    { name: "hand-opened", handOpen: true, active: [], folded: undefined, open: true },
    { name: "idle", handOpen: false, active: [], folded: undefined, open: false },
    { name: "active", handOpen: false, active: ["t1"], folded: undefined, open: true },
    { name: "folded, same tokens", handOpen: false, active: ["t1"], folded: ["t1"], open: false },
    { name: "folded, new run", handOpen: false, active: ["t1", "t2"], folded: ["t1"], open: true },
  ])("isSubagentParentOpen: $name", ({ handOpen, active, folded, open }) => {
    expect(
      isSubagentParentOpen({
        handOpen,
        activeTokens: active,
        foldedTokens: folded === undefined ? undefined : new Set(folded),
      }),
    ).toBe(open);
  });

  it("toggleSubagentParent folds an open parent and opens a closed one", () => {
    const folded = toggleSubagentParent(
      { expanded: ["p", "q"], folded: new Map() },
      "p",
      ["t1"],
      true,
    );

    expect(folded.expanded).toEqual(["q"]);
    expect(folded.folded.get("p")).toEqual(new Set(["t1"]));

    const reopened = toggleSubagentParent(folded, "p", ["t1"], false);

    expect(reopened.expanded).toEqual(["q", "p"]);
    expect(reopened.folded.has("p")).toBe(false);
  });
});

describe("shownSubagentChildren", () => {
  const children: SubagentTreeNode[] = Array.from({ length: 7 }, (_, index) => ({
    key: `c${index}`,
    ref: { environmentId: local, threadId: ThreadId.make(`c${index}`) },
    activity: "finished",
    lastActivityAt: "",
  }));

  it.each([
    { showAll: false, keepKey: null, shown: ["c0", "c1", "c2", "c3", "c4"], hidden: 2 },
    { showAll: true, keepKey: null, shown: children.map((child) => child.key), hidden: 0 },
    { showAll: false, keepKey: "c6", shown: ["c0", "c1", "c2", "c3", "c4", "c6"], hidden: 1 },
    { showAll: false, keepKey: "c1", shown: ["c0", "c1", "c2", "c3", "c4"], hidden: 2 },
  ])("showAll $showAll, keep $keepKey", ({ showAll, keepKey, shown, hidden }) => {
    const result = shownSubagentChildren(children, { showAll, keepKey });

    expect(result.shown.map((child) => child.key)).toEqual(shown);
    expect(result.hiddenCount).toBe(hidden);
  });
});

describe("route", () => {
  const tree = build([
    shell("root"),
    shell("child", { parent: "root" }),
    shell("grandchild", { parent: "child" }),
  ]);

  it("routeActiveTokens marks every ancestor of the route thread", () => {
    const route = key("grandchild");

    expect(routeActiveTokens(route, tree)).toEqual(
      new Map([
        [key("child"), `${route}:route`],
        [key("root"), `${route}:route`],
      ]),
    );
    expect(routeActiveTokens(null, tree).size).toBe(0);
  });

  // A folded parent still shows the open subagent's row, so folding never moves the highlight.
  it.each([
    { name: "grandchild", route: "grandchild", listed: "root", row: "grandchild" },
    { name: "child", route: "child", listed: "root", row: "child" },
    { name: "route not in tree", route: "side", listed: "root", row: "root" },
    { name: "listed row is not an ancestor", route: "grandchild", listed: "other", row: "other" },
    { name: "no route", route: null, listed: "root", row: "root" },
  ])("resolveNestedRouteRowKey: $name", ({ route, listed, row }) => {
    expect(resolveNestedRouteRowKey(route === null ? null : key(route), key(listed), tree)).toBe(
      key(row),
    );
  });
});

describe("subagentParentState", () => {
  const counted = (count: number) => ({ subagentCount: count });

  it("lists every non-archived counted thread, even with no loaded children", () => {
    const tree = build([
      shell("root", counted(2)),
      shell("gone", { ...counted(1), archivedAt: at(5) }),
      shell("plain"),
    ]);

    expect([...tree.countedParents.keys()]).toEqual([key("root")]);
    expect(tree.countedParents.get(key("root"))).toEqual({
      environmentId: local,
      threadId: ThreadId.make("root"),
    });
  });

  it.each([
    {
      name: "loaded children",
      threads: [shell("root"), shell("child", { parent: "root" })],
      read: undefined,
      state: "has",
    },
    {
      name: "counted, read pending",
      threads: [shell("root", counted(1))],
      read: "pending",
      state: "has",
    },
    {
      name: "counted, read failed",
      threads: [shell("root", counted(1))],
      read: "failed",
      state: "has",
    },
    {
      name: "counted, folded",
      threads: [shell("root", counted(1))],
      read: undefined,
      state: "has",
    },
    {
      name: "counted, settled empty",
      threads: [shell("root", counted(1))],
      read: "settled",
      state: "empty",
    },
    {
      name: "counted, settled with children",
      threads: [shell("root", counted(1)), shell("child", { parent: "root" })],
      read: "settled",
      state: "has",
    },
    {
      name: "archived counted parent",
      threads: [shell("root", { ...counted(1), archivedAt: at(5) })],
      read: "settled",
      state: "none",
    },
    { name: "older server, no count", threads: [shell("root")], read: undefined, state: "none" },
  ] as const)("$name → $state", ({ threads, read, state }) => {
    expect(subagentParentState(build(threads), key("root"), read)).toBe(state);
  });
});
