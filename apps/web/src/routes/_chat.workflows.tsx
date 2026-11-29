import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { createFileRoute } from "@tanstack/react-router";

import { readWorkflowPane } from "../components/workflows/workflowPane.logic";
import { WorkflowsPage, type WorkflowsSearch } from "../components/workflows/WorkflowsPage";
import { Predicate, type Types } from "effect";

const sliceParam = (value: string) => value.slice(0, splitsSurrogatePair(value, 200) ? 199 : 200);

/** The address values this route reads, still unparsed. */
interface WorkflowsSearchInput {
  readonly env?: unknown;
  readonly run?: unknown;
  readonly pane?: unknown;
  readonly tab?: unknown;
  readonly definitions?: unknown;
  readonly file?: unknown;
}

function validateWorkflowsSearch(raw: WorkflowsSearchInput): WorkflowsSearch {
  const search: Types.Mutable<WorkflowsSearch> = {};

  if (Predicate.isString(raw.env) && raw.env) search.env = sliceParam(raw.env);

  if (Predicate.isString(raw.run) && raw.run) search.run = sliceParam(raw.run);
  const pane = readWorkflowPane(raw.pane, raw.tab);
  search.pane = pane.pane;
  search.tab = pane.tab;

  if (raw.definitions === true || raw.definitions === "true") search.definitions = true;

  if (Predicate.isString(raw.file) && raw.file) search.file = sliceParam(raw.file);

  return search;
}

export const Route = createFileRoute("/_chat/workflows")({
  validateSearch: validateWorkflowsSearch,
  component: WorkflowsPage,
});
