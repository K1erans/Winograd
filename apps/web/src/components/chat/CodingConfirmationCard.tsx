import { useAtomValue } from "@effect/atom-react";
import { useGT, useLocale, useMessages } from "gt-react";
import { memo } from "react";

import { Button } from "../ui/button";
import {
  answerCodingConfirmation,
  codingConfirmationRequestAtom,
  type CodingConfirmationRequest,
} from "./codingConfirmation";
import { runtimeModeConfig } from "./runtimeModeConfig";

function CodingConfirmationBody(props: {
  readonly routeKey: string;
  readonly request: CodingConfirmationRequest;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { routeKey, request } = props;

  const levelOf = (mode: CodingConfirmationRequest["projects"][number]["runtimeMode"]) =>
    m(runtimeModeConfig[mode].label);

  const projects = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    request.projects.map((project) => project.title),
  );

  const [first] = request.projects;
  const sameLevel = request.projects.every((project) => project.runtimeMode === first?.runtimeMode);

  return (
    <div
      role="status"
      className="mb-2 flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0 break-words">
        {first === undefined ? null : sameLevel ? (
          <p className="text-foreground">
            {gt("Coding task in {projects}? Agents will use {level}.", {
              projects,
              level: levelOf(first.runtimeMode),
            })}
          </p>
        ) : (
          <>
            <p className="text-foreground">{gt("Coding task in {projects}?", { projects })}</p>
            {request.projects.map((project) => (
              <p key={project.projectId} className="text-muted-foreground">
                {gt("Agents will use {level} in {project}.", {
                  level: levelOf(project.runtimeMode),
                  project: project.title,
                })}
              </p>
            ))}
          </>
        )}
        <p className="text-xs text-muted-foreground">{gt("Asked once for each project.")}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => answerCodingConfirmation(routeKey, request.id, "chat")}
        >
          {gt("Keep as chat")}
        </Button>
        <Button size="sm" onClick={() => answerCodingConfirmation(routeKey, request.id, "start")}>
          {gt("Start")}
        </Button>
      </div>
    </div>
  );
}

/** Holds a New draft's first send until someone confirms the coding task. */
export const CodingConfirmationCard = memo(function CodingConfirmationCard(props: {
  routeKey: string;
}) {
  const request = useAtomValue(codingConfirmationRequestAtom(props.routeKey));

  return request === null ? null : (
    <CodingConfirmationBody routeKey={props.routeKey} request={request} />
  );
});
