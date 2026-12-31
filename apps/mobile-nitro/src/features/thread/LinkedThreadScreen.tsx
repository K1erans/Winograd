import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  isLinkedThreadWorking,
  type LinkedThreadFailure,
  type LinkedThreadTarget,
  linkedThreadFailure,
} from "@t3tools/client-runtime/linked-thread";
import {
  buildThreadFeed,
  createThreadFeedCache,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  linkedThreadPairingAtom,
  peerLinkEnvironment,
  useConnectLinkedEnvironment,
} from "../../state/peerLinks.ts";
import { Button } from "../../ui/Button.tsx";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

/** One feed entry, reading rows only: what needs the thread's environment is left out. */
function LinkedThreadEntry(props: { readonly entry: ThreadFeedEntry }) {
  const theme = useTheme();
  const { entry } = props;
  if (entry.type === "activity-group") {
    return (
      <View layout={{ gap: 6 }}>
        {entry.activities.map((activity) => (
          <Text
            key={activity.id}
            fontSize={12}
            color={activity.status === "failure" ? theme.danger : theme.muted}
            numberOfLines={1}
            iosRenderer="label"
          >
            {activity.summary}
          </Text>
        ))}
      </View>
    );
  }
  if (entry.type === "sent-message") return <Markdown text={entry.text} />;
  if (entry.type !== "message" || entry.message.text.trim() === "") return null;
  return entry.message.role === "user" ? (
    <View
      layout={{
        alignSelf: "flex-end",
        marginLeft: 40,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 10,
        paddingBottom: 10,
      }}
      style={{ background: theme.userBubble, cornerRadius: 18 }}
    >
      <Text fontSize={14} color={theme.userBubbleForeground} numberOfLines={0}>
        {entry.message.text}
      </Text>
    </View>
  ) : (
    <Markdown text={entry.message.text} />
  );
}

function FailureCard(props: {
  readonly failure: LinkedThreadFailure;
  readonly stale: boolean;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{ gap: 4, padding: 14, borderWidth: 1 }}
      style={{
        background: theme.dangerBackground,
        borderColor: theme.dangerBorder,
        cornerRadius: 16,
      }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.danger}>
        {props.failure.title}
      </Text>
      <Text fontSize={14} color={theme.danger} numberOfLines={0}>
        {props.stale
          ? `${props.failure.detail} ${m(msg("Showing what was read before."))}`
          : props.failure.detail}
      </Text>
      {props.failure.retryable ? (
        <View layout={{ marginTop: 8 }}>
          <Button label={m(msg("Try again"))} compact onPress={props.onRetry} />
        </View>
      ) : null}
    </View>
  );
}

export type LinkedThreadInspectorProps = DetailRoutes["LinkedThread"] & {
  readonly onConnected: () => void;
  readonly onMaximize: () => void;
  readonly onBackToAgents?: () => void;
};

/**
 * Shows the read-only stream until this device connects to the thread's environment.
 */
export function LinkedThreadScreen(props?: { readonly inspector?: LinkedThreadInspectorProps }) {
  const locale = useLocale();
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const footerBottom = useFloatingBottom(6, 10);
  const routeParams = useRoute().params as DetailRoutes["LinkedThread"];
  const inspector = props?.inspector;
  const params = inspector ?? routeParams;
  const [target] = useState<LinkedThreadTarget>(() => ({
    viaEnvironmentId: EnvironmentId.make(params.viaEnvironmentId),
    environmentId: EnvironmentId.make(params.environmentId),
    threadId: ThreadId.make(params.threadId),
    label: params.label,
    title: params.title ?? null,
  }));
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const active = focused && foreground;
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(target.environmentId)) ===
    "connected";
  const shouldPair = useAtomValue(
    linkedThreadPairingAtom(active && !connected ? target.environmentId : null),
    (result) => result._tag === "Success" && result.value,
  );
  const connection = useConnectLinkedEnvironment(target);
  const tried = useRef(false);
  const follow = useEffectEvent(() => {
    if (connected) {
      if (inspector) inspector.onConnected();
      else
        navigation.replace("Thread", {
          environmentId: target.environmentId,
          threadId: target.threadId,
          title: target.title ?? "",
          subtitle: "",
        });
    } else if (!tried.current) {
      tried.current = true;
      void connection.connect();
    }
  });
  useEffect(() => {
    if (active && (connected || (shouldPair && connection.mayPair))) follow();
  }, [active, connected, shouldPair, connection.mayPair]);
  const [viewTarget] = useState(() => ({
    environmentId: target.viaEnvironmentId,
    input: { environmentId: target.environmentId, threadId: target.threadId },
  }));
  const via =
    useAtomValue(
      environmentPresentations.presentationAtom(target.viaEnvironmentId),
      (presentation) => presentation?.entry.target.label,
    ) ?? m(msg("this environment"));
  // The stream runs while this screen is mounted; what it last showed stays for a return visit.
  const live = useAtomValue(peerLinkEnvironment.threadView(viewTarget));
  const retry = useAtomRefresh(peerLinkEnvironment.threadView(viewTarget));
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(viewTarget));
  const error = (live._tag === "Failure" ? Cause.squash(live.cause) : null) ?? view?.error ?? null;
  const failure =
    error === null ? null : linkedThreadFailure(error, { via, label: target.label }, m);
  const projection = view?.thread.projection ?? null;
  const [feedCache] = useState(createThreadFeedCache);
  const feed =
    projection === null
      ? []
      : buildThreadFeed(projection.visibleTurnItems, {
          attempts: projection.attempts,
          nodes: projection.nodes,
          cache: feedCache,
          resolve: m,
          locale,
        });
  const working = projection !== null && isLinkedThreadWorking(projection);
  const showHistoryError =
    view !== null && view.thread.historyCursor !== null && view.history.failed;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {inspector === undefined ? null : (
        <NavigationBar
          title={{
            text: params.title ?? m(msg`Thread on ${{ label: params.label }}`),
            subtitle: params.label,
          }}
          actions={{
            items: [
              ...(inspector.onBackToAgents === undefined
                ? []
                : [
                    {
                      id: "back-to-agents",
                      title: m(msg("Agents")),
                      systemImage: "chevron.left",
                    },
                  ]),
              {
                id: "maximize",
                title: m(msg("Expand")),
                systemImage: "arrow.up.left.and.arrow.down.right",
              },
            ],
            onSelect: (id) => {
              if (id === "back-to-agents") inspector.onBackToAgents?.();
              else inspector.onMaximize();
            },
          }}
        />
      )}
      <ScrollPage gap={12} paddingTop={12} paddingBottom={12} paddingHorizontal={20}>
        {view === null || projection === null ? (
          failure === null ? (
            <View
              key="reading"
              layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 24 }}
            >
              <ActivityIndicator />
              <Text fontSize={14} color={theme.muted}>
                {m(msg`Reading from ${{ label: target.label }}…`)}
              </Text>
            </View>
          ) : (
            <FailureCard key="failure" failure={failure} stale={false} onRetry={retry} />
          )
        ) : (
          <>
            {view.thread.historyCursor !== null ? (
              <View key="earlier" layout={{ alignItems: "center", gap: 4 }}>
                <View>
                  <Button
                    label={view.history.loading ? m(msg("Loading…")) : m(msg("Load earlier"))}
                    tone="text"
                    compact
                    disabled={view.history.loading}
                    onPress={view.loadEarlier}
                  />
                </View>
                {showHistoryError ? (
                  <Text fontSize={12} color={theme.danger} textAlign="center">
                    {m(msg("Could not load earlier turns. Try again."))}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {feed.length === 0 ? (
              <Text key="empty" fontSize={14} color={theme.muted}>
                {m(msg("Nothing in this thread yet."))}
              </Text>
            ) : null}
            {feed.map((entry) => (
              <LinkedThreadEntry key={entry.id} entry={entry} />
            ))}
            {failure === null ? null : (
              <FailureCard key="failure" failure={failure} stale onRetry={retry} />
            )}
          </>
        )}
      </ScrollPage>
      <GlassSurface
        cornerRadius={22}
        layout={{
          marginLeft: insets.left + 12,
          marginRight: insets.right + 12,
          marginBottom: footerBottom,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 12,
          paddingBottom: 12,
          gap: 2,
        }}
      >
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {m(msg("Read-only"))}
        </Text>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="label">
          {working
            ? m(msg`On ${{ label: target.label }} via ${{ via }} · Working`)
            : m(msg`On ${{ label: target.label }} via ${{ via }}`)}
        </Text>
      </GlassSurface>
    </View>
  );
}
