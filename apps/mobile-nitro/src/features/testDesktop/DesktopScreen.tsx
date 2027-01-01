import { T3UIKit } from "app-t3uikit";
import * as Base64 from "effect/encoding/Base64";
import { useAtomValue, useAtomRefresh } from "@effect/atom-react";
import {
  desktopHostLabel,
  desktopLabels,
  desktopReplyScript,
  mobileDesktopDocument,
  type DesktopReply,
  type DesktopUpdate,
} from "@t3tools/client-runtime/test-desktop/mobile";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View, Text } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { randomUUID, t3Platform } from "../../platform/native.ts";
import { addSharedAttachmentFiles } from "../../state/composerAttachments.ts";
import { useEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { desktops, useCanUseDesktop } from "../../state/testDesktop.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { shareFile } from "../../ui/uikit.ts";
import { type RunScript, WebView } from "../../ui/WebView.tsx";
import script from "./desktopStream.generated.ts";

const source = { html: mobileDesktopDocument(script), baseURL: "about:blank" };

export function DesktopScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  // SAFETY: detailScreens registers this component only for ThreadDesktop.
  const { environmentId, threadId } = useRoute().params as DetailRoutes["ThreadDesktop"];
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  const run = useRef<RunScript | null>(null);
  const thread = useAtomValue(environmentThreadShells.threadShellAtom({ environmentId, threadId }));
  const project = useAtomValue(projectAtomOrNone(environmentId, thread?.projectId));

  const labels = desktopLabels(useMessages());
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const allowed = useCanUseDesktop(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const atom = desktops.state({ environmentId, input: { threadId } });
  const result = useAtomValue(allowed ? atom : empty);
  const refresh = useAtomRefresh(atom);
  const [failed, setFailed] = useState(false);

  const update: DesktopUpdate = {
    type: "update",
    labels,
    nativePicker: true,
    canAttach: useEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    state: AsyncResult.isSuccess(result) ? result.value : null,
    error: !allowed
      ? labels.denied
      : AsyncResult.isFailure(result)
        ? String(Cause.squash(result.cause))
        : null,
    active: focused && foreground && allowed,
    deviceSupported: config?.environment.capabilities.deviceDesktop === true,
    workspace: [project?.title, thread?.worktreePath ?? project?.workspaceRoot]
      .filter(Boolean)
      .join(" · "),
    title: desktopHostLabel(config?.environment.label, environmentId),
    scripts:
      project && config
        ? resolveProjectScripts(config.settings, project).map(({ name, command }) => ({
            name,
            command,
          }))
        : [],
  };

  const close = () => navigation.goBack();
  const send = (reply: DesktopReply) => run.current?.(desktopReplyScript(reply));
  useEffect(() => {
    send(update);
  }, [send, update]);

  const onMessage = (data: string) => {
    void desktops
      .handle(
        data,
        { environmentId, threadId },
        update,
        send,
        close,
        refresh,
        shareFile,
        async (bytes, name) => {
          const directory = "desktop-captures/" + randomUUID();
          const platform = t3Platform();

          const uri = await platform.writeCacheFileBytes(
            directory + "/" + name,
            bytes.slice().buffer,
          );

          try {
            const result = await addSharedAttachmentFiles({
              key: environmentId + ":" + threadId,
              environmentId,
              fileURLs: [uri],
            });

            return result.addedCount === 1;
          } finally {
            await platform.removeCacheFiles(directory);
          }
        },
        pickDesktopFile,
      )
      .catch(() => setFailed(true));
  };

  const layout = {
    flex: 1,
    paddingLeft: insets.left,
    paddingRight: insets.right,
    paddingTop: insets.top,
    paddingBottom: bottomInset,
  };

  return (
    <View layout={layout}>
      {failed ? (
        <>
          <Text fontSize={15}>{labels.error}</Text>
          <Button label={labels.retry} onPress={() => setFailed(false)} />
          <Button label={labels.close} onPress={close} />
        </>
      ) : (
        <WebView
          key={environmentId}
          source={source}
          allowedURLs={["about:blank"]}
          layout={{ flex: 1 }}
          nested
          scrollEnabled={false}
          mediaPlaybackRequiresUserAction={false}
          onAttach={(_post, runScript) => {
            run.current = runScript;

            return () => {
              if (run.current === runScript) run.current = null;
            };
          }}
          onLoadError={() => setFailed(true)}
          onTerminate={() => setFailed(true)}
          onMessage={onMessage}
        />
      )}
    </View>
  );
}

const empty = Atom.make(AsyncResult.initial());

async function pickDesktopFile() {
  const picked = await new T3UIKit().pickDocuments({
    selectionLimit: 1,
    includeVideos: true,
    maxImageBytes: 4194304,
    maxImageEdge: 4096,
    imageMimeTypes: ["image/png", "image/jpeg"],
    // The document picker never opens the camera, so its video and label fields go unused.
    maxVideoBytes: 4194304,
    shutterLabel: "",
    recordingLabel: "",
    startVideoLabel: "",
    stopVideoLabel: "",
  });

  const platform = t3Platform();

  try {
    const file = picked.attachments[0];

    if (!file) return null;

    if (file.sizeBytes > 4194304) throw new RangeError();
    const data = await platform.readCacheFileBytes(file.path);

    if (data.byteLength > 4194304) throw new RangeError();

    return { name: file.name, data: Base64.encode(new Uint8Array(data)) };
  } finally {
    for (const file of picked.attachments) {
      await platform.removeCacheFiles(file.path);

      if (file.thumbnailPath) await platform.removeCacheFiles(file.thumbnailPath);
    }
  }
}
