import { useAtomValue, useAtomSet } from "@effect/atom-react";
import {
  type DraftProjectChoice,
  effectiveDraftProjectChoice,
} from "@t3tools/client-runtime/project-routing";
import { getProjectOrderKey } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FolderIcon, MessageCircleIcon, RouteIcon } from "lucide-react";
import { memo } from "react";

import { orderItemsByPreferredIds } from "../Sidebar.logic";
import { useProjects } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../../uiStateStore";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { draftProjectChoiceAtom, draftProjectRoutePendingAtom } from "./chatViewSend";
import { useComposerMenuState } from "./useComposerMenuState";
import { isRoutableProject, readFallbackProjectId } from "./useProjectRouteSend";

const PROJECT_VALUE_PREFIX = "project:";

function choiceValue(rawChoice: DraftProjectChoice, known: ReadonlySet<ProjectId>) {
  const choice = effectiveDraftProjectChoice(rawChoice, known);

  if (choice.kind === "project") return `${PROJECT_VALUE_PREFIX}${choice.projectId}`;

  return choice.kind === "chat" ? "chat" : "auto";
}

/**
 * Where a New draft's first message goes: Auto (Jev, else the last-used project), a chat, or one
 * project. Shown only when the environment has a real project to start in.
 */
export const ComposerProjectChip = memo(function ComposerProjectChip(props: {
  environmentId: EnvironmentId;
  routeKey: string;
}) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState();
  const choiceAtom = draftProjectChoiceAtom(props.routeKey);
  const choice = useAtomValue(choiceAtom);
  const setChoice = useAtomSet(choiceAtom);
  const pending = useAtomValue(draftProjectRoutePendingAtom(props.routeKey));
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const projects = useProjects();

  const routingEnabled =
    useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId))?.projectRouting
      .enabled === true;

  const permitted = useAtomValue(projectEnvironment.route.permissionAtom(props.environmentId));
  const jevRoutes = routingEnabled && permitted;

  const routable = orderItemsByPreferredIds({
    items: projects.filter((project) => isRoutableProject(project, props.environmentId)),
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });

  if (routable.length === 0) return null;

  const known = new Set(routable.map((project) => project.id));
  const value = choiceValue(choice, known);
  const chosen = routable.find((project) => `${PROJECT_VALUE_PREFIX}${project.id}` === value);
  const fallbackId = jevRoutes ? null : readFallbackProjectId(props.environmentId);
  const fallback = routable.find((project) => project.id === fallbackId);

  const label = pending
    ? gt("Routing…")
    : chosen
      ? chosen.title
      : value === "chat"
        ? gt("No project")
        : gt("Auto", { $context: "project choice, the app picks where the message starts" });

  const Icon = chosen ? FolderIcon : value === "chat" ? MessageCircleIcon : RouteIcon;

  const autoTooltip = jevRoutes
    ? gt("Jev picks the projects this message is about.")
    : fallback
      ? gt("Starts in {project}, the project you used last.", { project: fallback.title })
      : gt("Sends as a chat.");

  const tooltip = chosen
    ? gt("Starts in {project}.", { project: chosen.title })
    : value === "chat"
      ? gt("Sends as a chat, without a project.")
      : autoTooltip;

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <ComposerControl
                  size="xs"
                  aria-label={gt("Project: {choice}", { choice: label })}
                  aria-busy={pending || undefined}
                  disabled={pending}
                  data-chat-composer-project-chip="true"
                />
              }
            />
          }
        >
          {pending ? <Spinner size="sm" aria-hidden="true" /> : <Icon aria-hidden="true" />}
          <span className="max-w-40 truncate @max-[480px]/composer-surface:hidden">{label}</span>
        </TooltipTrigger>
        <TooltipPopup side="top">{tooltip}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        <MenuRadioGroup
          aria-label={gt("Project")}
          value={value}
          onValueChange={(next) => {
            if (next === value) return;

            if (next === "auto") setChoice({ kind: "auto" });
            else if (next === "chat") setChoice({ kind: "chat" });
            else {
              const project = routable.find(
                (candidate) => `${PROJECT_VALUE_PREFIX}${candidate.id}` === next,
              );

              if (project) setChoice({ kind: "project", projectId: project.id });
            }
          }}
        >
          <MenuRadioItem value="auto" closeOnClick>
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{gt("Auto")}</span>
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
          <MenuRadioItem value="chat" closeOnClick>
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{gt("No project")}</span>
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
          <MenuSeparator />
          {routable.map((project) => (
            <MenuRadioItem
              key={project.id}
              value={`${PROJECT_VALUE_PREFIX}${project.id}`}
              closeOnClick
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{project.title}</span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
});
