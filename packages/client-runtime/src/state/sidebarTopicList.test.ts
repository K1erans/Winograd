import { EnvironmentId, ThreadId, TopicId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { buildSidebarTopicList, topicListKey } from "./sidebarTopicList.ts";

const localEnv = EnvironmentId.make("env-local");
const remoteEnv = EnvironmentId.make("env-remote");

function thread(
  id: string,
  topicId?: string | null,
  options: { environmentId?: EnvironmentId; name?: string; summary?: string } = {},
) {
  return {
    environmentId: options.environmentId ?? localEnv,
    id: ThreadId.make(id),
    topic:
      topicId === undefined || topicId === null
        ? topicId
        : {
            id: TopicId.make(topicId),
            name: options.name ?? `Topic ${topicId}`,
            summary: options.summary ?? `Summary ${topicId}`,
          },
  };
}

const build = (
  threads: ReadonlyArray<ReturnType<typeof thread>>,
  options: { collapsed?: ReadonlyArray<string>; open?: ReturnType<typeof thread> } = {},
) =>
  buildSidebarTopicList({
    threads,
    collapsedTopicKeys: new Set(options.collapsed),
    openThreadKey: options.open
      ? scopedThreadKey(scopeThreadRef(options.open.environmentId, options.open.id))
      : null,
  });

const layout = (items: ReturnType<typeof build>) =>
  items.map((item) =>
    item.kind === "thread" ? item.thread.id : `${item.topicId}[${item.threads.map((t) => t.id)}]`,
  );

describe("buildSidebarTopicList", () => {
  it("returns nothing for empty input", () => {
    expect(build([])).toEqual([]);
  });

  it("keeps threads without a topic as cards, including topic: null", () => {
    const threads = [thread("a"), thread("b", null), thread("c", undefined)];

    expect(build(threads)).toEqual(threads.map((item) => ({ kind: "thread", thread: item })));
  });

  it("orders cards and topics by the input order", () => {
    const items = build([
      thread("a"),
      thread("b", "t1"),
      thread("c"),
      thread("d", "t2"),
      thread("e", "t1"),
      thread("f", "t2"),
    ]);

    expect(layout(items)).toEqual(["a", "t1[b,e]", "c", "t2[d,f]"]);
  });

  it("places a topic at its first member even when other members sit far below", () => {
    const items = build([
      thread("a", "t1"),
      thread("b"),
      thread("c"),
      thread("d"),
      thread("e", "t1"),
    ]);

    expect(layout(items)).toEqual(["t1[a,e]", "b", "c", "d"]);
  });

  it("counts the visible members passed in", () => {
    const [item] = build([thread("a", "t1"), thread("b", "t1"), thread("c", "t1")]);

    expect(item).toMatchObject({ kind: "topic", count: 3 });
  });

  it("shows a topic with one visible member as a plain card", () => {
    const only = thread("a", "t1");

    expect(build([only, thread("b")])).toEqual([
      { kind: "thread", thread: only },
      { kind: "thread", thread: thread("b") },
    ]);
  });

  it("keeps the same topic id in two environments separate", () => {
    const items = build([
      thread("a", "t1"),
      thread("b", "t1", { environmentId: remoteEnv }),
      thread("c", "t1"),
      thread("d", "t1", { environmentId: remoteEnv }),
    ]);

    expect(items.map((item) => item.kind === "topic" && item.key)).toEqual([
      topicListKey(localEnv, TopicId.make("t1")),
      topicListKey(remoteEnv, TopicId.make("t1")),
    ]);
    expect(layout(items)).toEqual(["t1[a,c]", "t1[b,d]"]);
  });

  it("takes name and summary from the first member", () => {
    const [item] = build([
      thread("a", "t1", { name: "First", summary: "First summary" }),
      thread("b", "t1", { name: "Second", summary: "Second summary" }),
    ]);

    expect(item).toMatchObject({
      kind: "topic",
      key: `${localEnv}:t1`,
      environmentId: localEnv,
      topicId: "t1",
      name: "First",
      summary: "First summary",
      collapsed: false,
    });
  });

  it("hides members of a collapsed topic but keeps the count", () => {
    const members = [thread("a", "t1"), thread("b", "t1"), thread("c", "t1")];
    const [item] = build(members, { collapsed: [topicListKey(localEnv, TopicId.make("t1"))] });

    expect(item).toMatchObject({
      kind: "topic",
      collapsed: true,
      count: 3,
      threads: [],
      hiddenThreads: members,
    });
  });

  it("keeps the open thread in a collapsed topic", () => {
    const open = thread("b", "t1");

    const first = thread("a", "t1");
    const last = thread("c", "t1");

    const [item] = build([first, open, last], {
      collapsed: [topicListKey(localEnv, TopicId.make("t1"))],
      open,
    });

    expect(item).toMatchObject({
      kind: "topic",
      collapsed: true,
      count: 3,
      threads: [open],
      hiddenThreads: [first, last],
    });
  });

  it("lists every member of an expanded topic in input order", () => {
    const first = thread("a", "t1");
    const open = thread("b", "t1");
    const [item] = build([first, open], { open });

    expect(item).toMatchObject({
      kind: "topic",
      collapsed: false,
      threads: [first, open],
      hiddenThreads: [],
    });
  });
});
