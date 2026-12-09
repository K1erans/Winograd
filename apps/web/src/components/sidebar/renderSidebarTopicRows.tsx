import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { SidebarTopicListItem } from "@t3tools/client-runtime/state/sidebar-topic-list";
import type { ReactNode } from "react";

import { SidebarSectionLabel } from "./SidebarListMarkers";
import { SidebarTopicHeader, sidebarTopicRowId } from "./SidebarTopicHeader";
import { sidebarTopicDropId } from "./sidebarTopicMode.logic";

export function renderSidebarTopicRows(input: {
  topicItems: readonly SidebarTopicListItem<EnvironmentThreadShell>[];
  recentsLabel: string | null;
  renderThreadRow: (
    thread: EnvironmentThreadShell,
    section: "active",
    folderRow?: string,
    nested?: boolean,
  ) => ReactNode;
  toggleTopic: (topicKey: string) => void;
  /** The droppable a dragged thread hovers, when a drop there would group it. */
  dropOverId: string | null;
}): ReactNode[] {
  const rows: ReactNode[] = [];

  if (input.recentsLabel !== null && input.topicItems.length > 0) {
    rows.push(<SidebarSectionLabel key="recents-label" label={input.recentsLabel} />);
  }

  for (const topicItem of input.topicItems) {
    if (topicItem.kind === "thread") {
      rows.push(input.renderThreadRow(topicItem.thread, "active"));
      continue;
    }

    const topicRow = sidebarTopicRowId(topicItem.key);
    const dropId = sidebarTopicDropId(topicItem.key);

    rows.push(
      <SidebarTopicHeader
        key={topicRow}
        rowId={topicRow}
        dropId={dropId}
        dropOver={input.dropOverId === dropId}
        environmentId={topicItem.environmentId}
        topicId={topicItem.topicId}
        name={topicItem.name}
        summary={topicItem.summary}
        count={topicItem.count}
        collapsed={topicItem.collapsed}
        hiddenThreads={topicItem.hiddenThreads}
        onToggle={() => input.toggleTopic(topicItem.key)}
      />,
    );

    for (const member of topicItem.threads) {
      rows.push(input.renderThreadRow(member, "active", topicRow, true));
    }
  }

  return rows;
}
