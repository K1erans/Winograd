import type {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2CodingConfirmationRoute } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import { useGT, useLocale, useMessages } from "gt-react";
import { memo, useState } from "react";

import { projectPathLabel } from "../../projectNesting.logic";
import { useProjects } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import { saveCodingConfirmation } from "./codingConfirmation";
import { runtimeModeConfig } from "./runtimeModeConfig";

/** Holds a New chat's first turn in its project until someone confirms the coding task. */
export const CodingConfirmationCard = memo(function CodingConfirmationCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly projectId: ProjectId;
  readonly projectTitle: string | null;
  readonly runtimeMode: RuntimeMode;
  readonly route: OrchestrationV2CodingConfirmationRoute;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [answering, setAnswering] = useState(false);
  const projects = useProjects();

  const projectLabel =
    props.projectTitle === null
      ? null
      : projectPathLabel(projects, props.environmentId, props.projectId, props.projectTitle);

  const answerCodingConfirmation = useOrchestrationCommand(
    threadEnvironment.answerCodingConfirmation,
  );

  const answer = async (choice: "start" | "chat") => {
    setAnswering(true);

    // Not awaited: the server runs the held turn on the answer, not on the settings write.
    if (choice === "start") saveCodingConfirmation(props.environmentId, props.projectId);

    const result = await answerCodingConfirmation({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, requestId: props.requestId, answer: choice },
    });

    if (!Predicate.isTagged(result, "Success")) setAnswering(false);
  };

  const { route } = props;

  const reason = Match.value(route).pipe(
    Match.when(
      { kind: "jev" },
      ({ score }) =>
        gt`Routed by Jev · ${{ match: new Intl.NumberFormat(locale, { style: "percent" }).format(score) }} match · Asked once for each project`,
    ),
    Match.when({ kind: "last_used" }, () => gt`Last-used project · Asked once for each project`),
    Match.when({ kind: "picked" }, () => gt`Picked by you · Asked once for each project`),
    Match.exhaustive,
  );

  return (
    <div className="chat-content-lane flex flex-col gap-2 py-2">
      <div
        role="group"
        className="flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="min-w-0 break-words">
          <p className="text-foreground">
            {gt`Coding task in ${{ project: projectLabel ?? gt`this project` }}? Agents will use ${{ level: m(runtimeModeConfig[props.runtimeMode].label) }}.`}
          </p>
          <p className="text-xs text-muted-foreground">{reason}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={answering}
            onClick={() => void answer("chat")}
          >
            {gt`Keep as chat`}
          </Button>
          <Button size="sm" disabled={answering} onClick={() => void answer("start")}>
            {gt`Start`}
          </Button>
        </div>
      </div>
      <p role="status" className="text-xs text-muted-foreground">
        {gt`Waiting for you before the agent starts`}
      </p>
    </div>
  );
});
