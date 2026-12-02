import { AuthFilesystemWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CloudOffIcon, LockIcon } from "lucide-react";

import { useLocalMirrorSnapshot } from "../../state/localMirrorStatus";
import { useEnvironmentScopeDenied } from "../../state/session";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  deriveLocalMirrorStatusIndicator,
  resolveActiveLocalMirrorStatus,
} from "./LocalMirrorStatusBadge.logic";

export function LocalMirrorStatusBadge({
  environmentId,
  targetPath,
  workspaceRoot,
  isFile,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetPath: string | null;
  readonly workspaceRoot: string | null;
  readonly isFile: boolean;
}) {
  const gt = useGT();
  const snapshot = useLocalMirrorSnapshot();
  const writeScopeDenied = useEnvironmentScopeDenied(environmentId, AuthFilesystemWriteScope);

  const { mirror, fileStatus } = resolveActiveLocalMirrorStatus({
    environmentId,
    targetPath,
    workspaceRoot,
    isFile,
    mirrors: snapshot.mirrors,
    files: snapshot.files,
  });

  const indicator = deriveLocalMirrorStatusIndicator({
    mirror,
    fileStatus,
    writeScopeDenied,
  });

  if (indicator === null) return null;

  if (indicator.kind === "read-only") {
    const tooltip =
      indicator.pendingLocalChanges > 0
        ? gt(
            "{count, plural, one {{count} local edit will not sync with read-only access} other {{count} local edits will not sync with read-only access}}",
            { count: indicator.pendingLocalChanges },
          )
        : gt("Remote changes sync locally; local edits are not pushed.");

    return (
      <SharedTooltipTrigger
        label={tooltip}
        render={
          <Badge size="sm" variant="secondary">
            <LockIcon aria-hidden="true" />
            <span>{gt("Read-only access")}</span>
          </Badge>
        }
      />
    );
  }

  if (indicator.kind === "disconnected-pending") {
    const tooltip = gt(
      "{count, plural, one {{count} local change waiting to sync on reconnect} other {{count} local changes waiting to sync on reconnect}}",
      { count: indicator.pendingLocalChanges },
    );

    return (
      <SharedTooltipTrigger
        label={tooltip}
        render={
          <Badge size="sm" variant="warning">
            <CloudOffIcon aria-hidden="true" />
            <span>{gt("Disconnected · Pending sync")}</span>
          </Badge>
        }
      />
    );
  }

  return (
    <SharedTooltipTrigger
      label={gt("Local files remain editable offline and reconcile automatically on reconnect.")}
      render={
        <Badge size="sm" variant="warning">
          <CloudOffIcon aria-hidden="true" />
          <span>{gt("Disconnected")}</span>
        </Badge>
      }
    />
  );
}
