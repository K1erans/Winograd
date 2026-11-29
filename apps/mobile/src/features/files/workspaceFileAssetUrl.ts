import { AssetResource, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useMemo } from "react";

import { useAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import {
  isAbsolutePath,
  isAudioPreviewFile,
  isVideoPreviewFile,
  resolveWorkspaceFilePath,
} from "./filePath";

const [, MediaFileResource, DraftWorkspaceFileResource] = AssetResource.members;

// The server validates resource paths; skipping checks keeps a bad path a failed request, not a throw.
const UNCHECKED = { disableChecks: true } as const;

export function mediaFileResource(
  input: Omit<typeof MediaFileResource.Type, "_tag">,
): typeof MediaFileResource.Type {
  return MediaFileResource.make(input, UNCHECKED);
}

export function draftWorkspaceFileResource(
  input: Omit<typeof DraftWorkspaceFileResource.Type, "_tag">,
): typeof DraftWorkspaceFileResource.Type {
  return DraftWorkspaceFileResource.make(input, UNCHECKED);
}

export function useWorkspaceFileAssetUrlState(props: {
  readonly cwd: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly relativePath: string | null;
  readonly threadId: ThreadId | null;
  readonly draftCwd?: string | null;
}) {
  const absolutePath =
    props.cwd !== null && props.relativePath !== null
      ? resolveWorkspaceFilePath(props.cwd, props.relativePath)
      : null;

  const relativePath = props.relativePath;
  const draftCwd = props.draftCwd ?? null;

  const resource = useMemo<AssetResource | null>(() => {
    if (absolutePath === null || relativePath === null) return null;

    if (props.threadId !== null) {
      return {
        _tag:
          isVideoPreviewFile(absolutePath) ||
          isAudioPreviewFile(absolutePath) ||
          isAbsolutePath(relativePath)
            ? "media-file"
            : "workspace-file",
        threadId: props.threadId,
        path: absolutePath,
      };
    }

    if (draftCwd === null) return null;

    return draftWorkspaceFileResource({ cwd: draftCwd, path: relativePath });
  }, [absolutePath, relativePath, props.threadId, draftCwd]);

  const state = useAssetUrlState(props.environmentId, resource);
  const refresh = useRefreshAssetUrl(props.environmentId, resource);

  return { ...state, resource, refresh };
}
