import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { RouteIcon } from "lucide-react";
import { memo } from "react";

import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl } from "./ComposerControl";
import { draftProjectRoutePendingAtom, draftProjectRoutingAtom } from "./chatViewSend";

/**
 * Lets a New chat's first message skip Jev. Shown only where routing would run: the
 * environment has it on and this connection may start threads.
 */
export const ComposerProjectRouteToggle = memo(function ComposerProjectRouteToggle(props: {
  environmentId: EnvironmentId;
  routeKey: string;
}) {
  const gt = useGT();

  const routingEnabled =
    useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId))?.projectRouting
      .enabled === true;

  const permitted = useAtomValue(projectEnvironment.route.permissionAtom(props.environmentId));
  const routeAtom = draftProjectRoutingAtom(props.routeKey);
  const on = useAtomValue(routeAtom);
  const setOn = useAtomSet(routeAtom);
  const pending = useAtomValue(draftProjectRoutePendingAtom(props.routeKey));

  if (!routingEnabled || !permitted) return null;

  const label = pending ? gt("Routing…") : gt("Jev", { $context: "name of the project router" });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ComposerControl
            size="xs"
            aria-pressed={on}
            aria-label={gt("Route with Jev")}
            aria-busy={pending || undefined}
            disabled={pending}
            data-chat-composer-project-route-toggle="true"
            onClick={() => setOn(!on)}
          />
        }
      >
        {pending ? <Spinner size="sm" aria-hidden="true" /> : <RouteIcon aria-hidden="true" />}
        <span className="@max-[480px]/composer-surface:hidden">{label}</span>
      </TooltipTrigger>
      <TooltipPopup side="top">
        {on
          ? gt("Jev picks the projects this message is about and starts the thread there.")
          : gt("Sends as a chat.")}
      </TooltipPopup>
    </Tooltip>
  );
});
