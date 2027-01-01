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
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useComposerAttachmentActions } from "../../state/use-composer-attachment-actions";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentScope } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import script from "@t3tools/mobile-desktop-stream";
import { useMessages } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { Button } from "../../components/ui/Button";
import { AppText } from "../../components/ui/AppText";
import { useAppForeground } from "../../lib/appState";
import {
  writeGeneratedAttachmentFile,
  shareGeneratedAttachment,
} from "../../lib/attachmentDownload";
import { useThreadShell, useProject } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { desktops, useCanUseDesktop } from "../../state/testDesktop";

const source = { html: mobileDesktopDocument(script), baseUrl: "about:blank" };

export function DesktopScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }>) {
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const threadId = ThreadId.make(route.params.threadId);
  const insets = useSafeAreaInsets();
  const webView = useRef<WebView<object>>(null);
  const thread = useThreadShell({ environmentId, threadId });
  const project = useProject(thread ? { environmentId, projectId: thread.projectId } : null);

  const labels = desktopLabels(useMessages());
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const allowed = useCanUseDesktop(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canAttach = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const { onAttachPreviewFile } = useComposerAttachmentActions({
    draftKey: scopedThreadKey(environmentId, threadId),
    serverConfig: config,
    locked: !canAttach,
  });

  const atom = desktops.state({ environmentId, input: { threadId } });
  const result = useAtomValue(allowed ? atom : empty);
  const refresh = useAtomRefresh(atom);
  const [failed, setFailed] = useState(false);

  const update: DesktopUpdate = {
    type: "update",
    labels,
    canAttach,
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

  const send = (reply: DesktopReply) =>
    webView.current?.injectJavaScript(desktopReplyScript(reply));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forward host state and visibility to the isolated viewer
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
        (bytes, name) =>
          shareGeneratedAttachment({
            bytes,
            attachment: { name, mimeType: "application/octet-stream" },
            signal: new AbortController().signal,
          }),
        async (bytes, name, mimeType) => {
          let attached = false;
          await onAttachPreviewFile(
            async () => {
              const file = await writeGeneratedAttachmentFile({
                bytes,
                attachment: { name, mimeType },
              });

              return { name, mimeType, uri: file.uri, dispose: file.dispose };
            },
            () => {
              attached = true;
            },
          );

          return attached;
        },
      )
      .catch(() => setFailed(true));
  };

  const layout = {
    flex: 1,
    paddingLeft: insets.left,
    paddingRight: insets.right,
    paddingTop: insets.top,
    paddingBottom: insets.bottom,
  };

  return (
    <View style={layout}>
      {failed ? (
        <>
          <AppText>{labels.error}</AppText>
          <Button label={labels.retry} onPress={() => setFailed(false)} />
          <Button label={labels.close} onPress={close} />
        </>
      ) : (
        <WebView<object>
          ref={webView}
          key={environmentId}
          source={source}
          originWhitelist={["*"]}
          scrollEnabled={false}
          bounces={false}
          mixedContentMode="always"
          contentInsetAdjustmentBehavior="never"
          setSupportMultipleWindows={false}
          mediaPlaybackRequiresUserAction={false}
          onError={() => setFailed(true)}
          onContentProcessDidTerminate={() => setFailed(true)}
          onRenderProcessGone={() => setFailed(true)}
          onShouldStartLoadWithRequest={(request) => request.url === "about:blank"}
          onMessage={(event) => onMessage(event.nativeEvent.data)}
        />
      )}
    </View>
  );
}

const empty = Atom.make(AsyncResult.initial());
