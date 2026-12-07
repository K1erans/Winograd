import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readWorkflowPane } from "../components/workflows/workflowPane.logic";
import { WorkflowsPage, type WorkflowsSearch } from "../components/workflows/WorkflowsPage";
import { Predicate, type Types } from "effect";

const decodeSearchString = Schema.decodeUnknownOption(Schema.String);

const sliceParam = (value: Option.Option<string>) => {
  if (Option.isNone(value)) return undefined;
  const sliced = value.value.slice(0, splitsSurrogatePair(value.value, 200) ? 199 : 200);

  return sliced.trim() ? sliced : undefined;
};

/** The address values this route reads, still unparsed. */
interface WorkflowsSearchInput {
  readonly env?: unknown;
  readonly run?: unknown;
  readonly pane?: unknown;
  readonly tab?: unknown;
  readonly view?: unknown;
  readonly detail?: unknown;
  readonly definitions?: unknown;
  readonly file?: unknown;
}

function validateWorkflowsSearch(raw: WorkflowsSearchInput): WorkflowsSearch {
  const pane = readWorkflowPane(raw.pane, raw.tab);

  const search: Types.Mutable<WorkflowsSearch> = {
    // Always set so a number or blank in the URL cannot fall through from the unvalidated search.
    env: sliceParam(decodeSearchString(raw.env)),
    run: sliceParam(decodeSearchString(raw.run)),
    pane: pane.pane,
    tab: pane.tab,
    // Kept whole: a cut name would open, and save over, a different file.
    file: Predicate.isString(raw.file) && raw.file.trim() ? raw.file : undefined,
  };

  if (raw.view === "queue") {
    search.view = "queue";

    if (raw.detail === "run") search.detail = "run";
  }

  if (raw.definitions === true || raw.definitions === "true") search.definitions = true;

  return search;
}

export const Route = createFileRoute("/_chat/workflows")({
  validateSearch: validateWorkflowsSearch,
  component: WorkflowsPage,
});
