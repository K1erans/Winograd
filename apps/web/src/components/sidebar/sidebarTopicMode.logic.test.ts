import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TOPIC_NAME_MAX_LENGTH,
  TopicId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { buildTopicModeList, planTopicDrop, sidebarTopicDropId } from "./sidebarTopicMode.logic";

const environmentId = EnvironmentId.make("local");
const topic = { id: TopicId.make("topic-1"), name: "Sidebar polish", summary: "Counts" };

function thread(id: string, withTopic = false): EnvironmentThreadShell {
  const shell = makeThreadFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId: ProjectId.make("demo"),
    title: id,
  });

  return withTopic ? { ...shell, topic } : shell;
}

const keyOf = (value: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(value.environmentId, value.id));

const noneCollapsed = new Set<string>();

describe("buildTopicModeList", () => {
  it("lists threads in the active order, not the folder order", () => {
    const [a, b, c] = [thread("a", true), thread("b"), thread("c", true)];

    const list = buildTopicModeList({
      activeThreads: [a, b, c],
      unpinnedFolderThreads: [c, b, a],
      collapsedTopicKeys: noneCollapsed,
      openThreadKey: null,
    });

    expect(
      list.items.map((item) => (item.kind === "topic" ? item.threads : [item.thread])),
    ).toEqual([[a, c], [b]]);

    expect(list.renderedThreads).toEqual([a, c, b]);
  });

  it("leaves threads that unpinned folders do not hold out of the list", () => {
    const [pinnedFolderThread, free] = [thread("pinned-folder", true), thread("free", true)];

    const list = buildTopicModeList({
      activeThreads: [pinnedFolderThread, free],
      unpinnedFolderThreads: [free],
      collapsedTopicKeys: noneCollapsed,
      openThreadKey: null,
    });

    expect(list.renderedThreads).toEqual([free]);
    expect(list.sourceKeys).toEqual(new Set([keyOf(free)]));
  });

  it("renders only the open thread of a collapsed topic", () => {
    const [a, b, c] = [thread("a", true), thread("b", true), thread("c")];

    const list = buildTopicModeList({
      activeThreads: [a, b, c],
      unpinnedFolderThreads: [a, b, c],
      collapsedTopicKeys: new Set([`${environmentId}:${topic.id}`]),
      openThreadKey: keyOf(b),
    });

    expect(list.renderedThreads).toEqual([b, c]);
    expect(list.sourceKeys.size).toBe(3);
  });
});

describe("planTopicDrop", () => {
  const otherTopic = { ...topic, id: TopicId.make("topic-2"), name: "Other" };
  const [a, b] = [thread("a", true), thread("b", true)];

  const [c, d] = [
    { ...thread("c"), topic: otherTopic },
    { ...thread("d"), topic: otherTopic },
  ];

  const loose = thread("loose");
  const elsewhere = { ...thread("elsewhere"), environmentId: EnvironmentId.make("remote") };

  const { items } = buildTopicModeList({
    activeThreads: [a, b, c, d, loose, elsewhere],
    unpinnedFolderThreads: [a, b, c, d, loose, elsewhere],
    collapsedTopicKeys: noneCollapsed,
    openThreadKey: null,
  });

  const plan = (dragged: EnvironmentThreadShell, overId: string) =>
    planTopicDrop(items, keyOf(dragged), overId);

  const header = sidebarTopicDropId(`${environmentId}:${otherTopic.id}`);

  it("does nothing on the dragged thread itself or on its own topic", () => {
    expect(plan(a, keyOf(a))).toEqual({ kind: "none" });
    expect(plan(a, keyOf(b))).toEqual({ kind: "none" });
    expect(plan(c, header)).toEqual({ kind: "none" });
  });

  it("joins the topic of a header or of a grouped thread", () => {
    const join = {
      kind: "join",
      environmentId,
      input: { threadId: loose.id, topicId: otherTopic.id },
    };

    expect(plan(loose, header)).toEqual(join);
    expect(plan(loose, keyOf(d))).toEqual(join);
    expect(plan(a, keyOf(c))).toEqual({ ...join, input: { ...join.input, threadId: a.id } });
  });

  it("creates a topic named after an ungrouped target", () => {
    expect(plan(a, keyOf(loose))).toEqual({
      kind: "create",
      environmentId,
      threadIds: [a.id, loose.id],
      name: "loose",
    });
  });

  it("clamps the suggested name to the topic name limit", () => {
    const long = { ...loose, title: `  ${"x".repeat(TOPIC_NAME_MAX_LENGTH + 5)}  ` };

    const { items: longItems } = buildTopicModeList({
      activeThreads: [a, long],
      unpinnedFolderThreads: [a, long],
      collapsedTopicKeys: noneCollapsed,
      openThreadKey: null,
    });

    expect(planTopicDrop(longItems, keyOf(a), keyOf(long))).toMatchObject({
      name: "x".repeat(TOPIC_NAME_MAX_LENGTH),
    });

    const emoji = { ...loose, title: `${"x".repeat(TOPIC_NAME_MAX_LENGTH - 1)}🙂 tail` };

    const { items: emojiItems } = buildTopicModeList({
      activeThreads: [a, emoji],
      unpinnedFolderThreads: [a, emoji],
      collapsedTopicKeys: noneCollapsed,
      openThreadKey: null,
    });

    expect(planTopicDrop(emojiItems, keyOf(a), keyOf(emoji))).toMatchObject({
      name: "x".repeat(TOPIC_NAME_MAX_LENGTH - 1),
    });
  });

  it("joins the real topic of a thread whose topic-mates are filtered out", () => {
    const { items: filteredItems } = buildTopicModeList({
      activeThreads: [a, c, loose],
      unpinnedFolderThreads: [a, c, loose],
      collapsedTopicKeys: noneCollapsed,
      openThreadKey: null,
    });

    expect(planTopicDrop(filteredItems, keyOf(loose), keyOf(c))).toEqual({
      kind: "join",
      environmentId,
      input: { threadId: loose.id, topicId: otherTopic.id },
    });

    expect(planTopicDrop(filteredItems, keyOf(c), keyOf(a))).toEqual({
      kind: "join",
      environmentId,
      input: { threadId: c.id, topicId: topic.id },
    });

    expect(planTopicDrop(filteredItems, keyOf(c), keyOf(d))).toEqual({ kind: "none" });
  });

  it("does nothing across environments or for an unknown target", () => {
    expect(plan(loose, keyOf(elsewhere))).toEqual({ kind: "none" });
    expect(plan(elsewhere, header)).toEqual({ kind: "none" });
    expect(plan(loose, "sidebar-marker-pinned-divider")).toEqual({ kind: "none" });
  });
});
