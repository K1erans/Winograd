import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId, TopicId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { buildTopicModeList } from "./sidebarTopicMode.logic";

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
