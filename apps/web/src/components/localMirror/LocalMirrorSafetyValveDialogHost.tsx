import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES,
  type EnvironmentId,
  type LocalMirrorFilterOverrides,
  type ProjectId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { addDirectoryExclusionGlob } from "@t3tools/shared/localMirrorFilter";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { Predicate } from "effect";
import { T, useGT, Var } from "gt-react";
import { FolderMinusIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironment } from "../../state/environments";
import {
  readLocalMirrorSafetyValveState,
  respondToLocalMirrorSafetyValve,
  subscribeLocalMirrorSafetyValveHost,
} from "../../state/localMirrorSafetyValve";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { formatLocalMirrorBytes } from "./localMirrorFormat";

function normalizeComparableRoot(value: string): string {
  const unified = value.replace(/\\/g, "/");

  return unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
}

function findMatchingProjectId(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): ProjectId | null {
  const target = normalizeComparableRoot(workspaceRoot.trim());
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);

  for (const project of projects) {
    if (project.environmentId !== environmentId) continue;

    if (normalizeComparableRoot(project.workspaceRoot) === target) {
      return project.id;
    }

    if (
      project.trackedFolders?.some((folder) => normalizeComparableRoot(folder.path) === target) ===
      true
    ) {
      return project.id;
    }
  }

  return null;
}

async function persistLocalMirrorDirectoryExclusion(input: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly directoryPath: string;
}): Promise<{
  readonly nextFilter: LocalMirrorFilterOverrides;
  readonly persisted: boolean;
}> {
  const settings = readEnvironment(input.environmentId)?.serverConfig?.settings ?? null;
  const projectId = findMatchingProjectId(input.environmentId, input.workspaceRoot);

  const baseFilter =
    settings !== null
      ? resolveProjectSettings(settings, projectId).settings.localMirrorFilter
      : DEFAULT_LOCAL_MIRROR_FILTER_OVERRIDES;

  const nextFilter = addDirectoryExclusionGlob(baseFilter, input.directoryPath);

  if (!readEnvironmentScope(input.environmentId, AuthSettingsWriteScope)) {
    return { nextFilter, persisted: false };
  }

  const patch: ServerSettingsPatch =
    projectId !== null
      ? {
          projectSettingsOverrides: {
            [projectId]: {
              ...settings?.projectSettingsOverrides[projectId],
              localMirrorFilter: nextFilter,
            },
          },
        }
      : { localMirrorFilter: nextFilter };

  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId: input.environmentId, input: { patch } },
    { reportFailure: false, reportDefect: false },
  );

  return {
    nextFilter,
    persisted: Predicate.isTagged(result, "Success"),
  };
}

/** Pauses bulk Local Mirror sync when a workspace exceeds the 25,000-file or 500 MB safety valve. */
export function LocalMirrorSafetyValveDialogHost() {
  const gt = useGT();
  const [excludingDir, setExcludingDir] = useState<string | null>(null);

  const { request, open } = useSyncExternalStore(
    subscribeLocalMirrorSafetyValveHost,
    readLocalMirrorSafetyValveState,
    readLocalMirrorSafetyValveState,
  );

  const handleExcludeDirectory = async (directoryPath: string) => {
    if (request === null || excludingDir !== null) return;
    setExcludingDir(directoryPath);

    const saved = await persistLocalMirrorDirectoryExclusion({
      environmentId: request.environmentId,
      workspaceRoot: request.workspaceRoot,
      directoryPath,
    });

    setExcludingDir(null);

    if (!saved.persisted) {
      toastManager.add({
        type: "info",
        title: gt("Excluded {directory} for this open", { directory: directoryPath }),
        description: gt(
          "This connection cannot save project settings, so the exclusion applies to this sync session only.",
        ),
      });
    }

    respondToLocalMirrorSafetyValve(request.id, {
      action: "exclude-directory",
      directoryPath,
      nextFilter: saved.nextFilter,
    });
  };

  const totalFilesFormatted = request?.safetyValve.totalFiles.toLocaleString() ?? "0";
  const totalBytesFormatted = request ? formatLocalMirrorBytes(request.safetyValve.totalBytes) : "";
  const maxFilesFormatted = request?.safetyValve.maxFiles.toLocaleString() ?? "25,000";
  const maxBytesFormatted = request ? formatLocalMirrorBytes(request.safetyValve.maxBytes) : "";

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && request !== null) {
          setExcludingDir(null);
          respondToLocalMirrorSafetyValve(request.id, { action: "cancel" });
        }
      }}
    >
      <AlertDialogPopup className="max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Large workspace detected before Local Mirror sync</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              This workspace has <Var>{totalFilesFormatted}</Var> files (
              <Var>{totalBytesFormatted}</Var>), exceeding the <Var>{maxFilesFormatted}</Var>-file
              or <Var>{maxBytesFormatted}</Var> safety threshold. Exclude heavy directories below to
              keep Local Mirror fast, or proceed anyway.
            </T>
          </AlertDialogDescription>
          {request && request.safetyValve.topDirectories.length > 0 ? (
            <div className="flex flex-col gap-2 pt-2 text-left">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Heaviest directories</T>
              </span>
              <ul className="max-h-60 divide-y divide-border/60 overflow-y-auto rounded-md border border-border/70 bg-muted/20">
                {request.safetyValve.topDirectories.map((dir) => {
                  const isExcludingThis = excludingDir === dir.path;

                  return (
                    <li
                      key={dir.path}
                      className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono font-medium text-foreground">
                          {dir.path}/
                        </div>
                        <div className="text-muted-foreground">
                          {gt("{count} files · {size}", {
                            count: dir.fileCount.toLocaleString(),
                            size: formatLocalMirrorBytes(dir.totalBytes),
                          })}
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={excludingDir !== null}
                        onClick={() => {
                          void handleExcludeDirectory(dir.path);
                        }}
                      >
                        {isExcludingThis ? (
                          <Spinner />
                        ) : (
                          <FolderMinusIcon aria-hidden="true" className="size-3.5" />
                        )}
                        <T>Exclude directory</T>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter key={request?.id}>
          <AlertDialogClose render={<Button variant="outline" disabled={excludingDir !== null} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            disabled={excludingDir !== null}
            onClick={() => {
              if (request !== null) {
                respondToLocalMirrorSafetyValve(request.id, { action: "proceed" });
              }
            }}
          >
            <T>Proceed anyway</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
