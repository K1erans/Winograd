import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { FolderInputIcon } from "lucide-react";

import { isElectron } from "../../env";
import { useServerConfigs } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useOrganizeSupported } from "../../state/organize";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { WorkspaceFrame } from "../WorkspaceFrame";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { organizeEnvironmentChoice } from "./organizePage.logic";
import { OrganizeWorkspace } from "./OrganizeWorkspace";

function NoOrganize(props: { readonly title: string; readonly description: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FolderInputIcon />
        </EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
        <EmptyDescription>{props.description}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function OrganizeEnvironment(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const known = useServerConfigs().has(props.environmentId);
  const supported = useOrganizeSupported(props.environmentId);

  if (supported) return <OrganizeWorkspace environmentId={props.environmentId} />;

  if (!known) return <Spinner className="self-center" />;

  return (
    <NoOrganize
      title={gt`Organize isn't available here`}
      description={gt`This server doesn't support Organize. Update it to organize its chats.`}
    />
  );
}

/** Jev's proposals for moving loose chats into projects, reviewed one environment at a time. */
export function OrganizePage(props: { readonly environment: string | undefined }) {
  const gt = useGT();
  const navigate = useNavigate();
  const configs = useServerConfigs();
  const primary = usePrimaryEnvironmentId();
  const { environments, isReady } = useEnvironments();

  const supported = [...configs].flatMap(([environmentId, config]) =>
    config.environment.capabilities.organize === true ? [environmentId] : [],
  );

  const environmentId = organizeEnvironmentChoice({
    requested: props.environment,
    primary,
    known: isReady ? environments.map((entry) => entry.environmentId) : null,
    supported,
  });

  // A server without Organize still offers the way to one that has it.
  const showPicker =
    environmentId !== null &&
    (supported.length > 1 || (supported.length > 0 && !supported.includes(environmentId)));

  const labelOf = (id: EnvironmentId) =>
    environments.find((entry) => entry.environmentId === id)?.label ?? id;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden">
        <WorkspacePageHeader electron={isElectron} className="gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted">
            <FolderInputIcon aria-hidden className="size-3.5 text-muted-foreground" />
          </span>
          <h1 className="shrink-0 text-sm font-semibold">
            <T>Organize</T>
          </h1>
          {environmentId !== null && showPicker ? (
            <div className="ms-auto flex min-w-0 items-center">
              <Select
                value={environmentId}
                onValueChange={(next) => {
                  const chosen = supported.find((candidate) => candidate === next);

                  if (chosen !== undefined) {
                    void navigate({ to: "/organize", search: { environment: chosen } });
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Server`} className="min-w-0 sm:w-56">
                  <SelectValue>{labelOf(environmentId)}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {supported.map((candidate) => (
                    <SelectItem key={candidate} value={candidate}>
                      {labelOf(candidate)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
        </WorkspacePageHeader>
        <WorkspaceFrame>
          <ScrollArea className="min-h-0 flex-1" observeContent>
            <WorkspacePageContainer className="gap-8 pt-8">
              {environmentId === null ? (
                <NoOrganize
                  title={gt`No server connected`}
                  description={gt`Connect to a server to organize its chats.`}
                />
              ) : (
                <OrganizeEnvironment key={environmentId} environmentId={environmentId} />
              )}
            </WorkspacePageContainer>
          </ScrollArea>
        </WorkspaceFrame>
      </div>
    </SidebarInset>
  );
}
