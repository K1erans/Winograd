import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  addonViewDocument,
  makeAddonViewGestureGate,
  makeAddonViewHost,
  type AddonViewContext,
  type AddonViewHost,
} from "@t3tools/client-runtime/mcp-apps/addon-view";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  AddonCallOpInput,
  AddonEffect,
  AddonId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Types from "effect/Types";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useAddonSnapshot, useAddonView, useCallAddonOp } from "~/addons/hooks";
import { runAddonEffect } from "~/addons/effects";
import { isElectron } from "~/env";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { cn, randomUUID } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { attachMcpAppDocumentLink } from "../chat/mcpAppDocumentLink";
import { Spinner } from "../ui/spinner";

/** An add-on view's html in the MCP App sandbox, with `window.winograd` bridged to the add-on. */
export function AddonViewFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly addonId: AddonId;
  readonly viewId: string;
  readonly threadId?: ThreadId;
  readonly className?: string;
}) {
  const { environmentId, addonId, viewId, threadId } = props;
  const gt = useGT();
  const theme = useHtmlRenderTheme();
  const snapshot = useAddonSnapshot(environmentId);
  const callOp = useCallAddonOp();

  const view = useAddonView(
    threadId === undefined
      ? { environmentId, addonId, viewId }
      : { environmentId, addonId, viewId, threadId },
  );

  const thread = useQuietThreadShell(
    threadId === undefined ? null : scopeThreadRef(environmentId, threadId),
  );

  const html = AsyncResult.isSuccess(view) ? view.value.html : null;
  const viewProps = AsyncResult.isSuccess(view) ? view.value.props : null;

  // The srcdoc is fixed per document, so theme changes reach it by message, not by reload.
  const [frameDocument, setFrameDocument] = useState<{
    readonly html: string;
    readonly proof: string;
    readonly srcDoc: string;
  } | null>(null);

  const [stopped, setStopped] = useState<"missing" | "navigated" | null>(null);

  if (html !== null && html !== frameDocument?.html) {
    const proof = randomUUID();
    setFrameDocument({ html, proof, srcDoc: addonViewDocument(html, { proof, theme }) });
    setStopped(null);
  }

  const readLive = useStableCallback(() => ({
    props,
    theme,
    viewProps,
    callOp,
    projectId: thread?.projectId,
    slot:
      viewId === ":settings"
        ? ("settings" as const)
        : (snapshot?.views.find((entry) => entry.addonId === addonId && entry.viewId === viewId)
            ?.slot ?? (threadId === undefined ? ("page" as const) : ("right-panel" as const))),
  }));

  const hostRef = useRef<AddonViewHost | null>(null);

  const attachFrame = useStableCallback((frame: HTMLIFrameElement) => {
    if (frameDocument === null) return;

    // Clicks inside the frame never reach this document, so app input here rules a gesture out.
    const gestures = makeAddonViewGestureGate();
    const onHostInput = () => gestures.hostInput();
    document.addEventListener("pointerdown", onHostInput, true);
    document.addEventListener("keydown", onHostInput, true);

    const takeUserGesture = () =>
      gestures.take({
        focused: document.activeElement === frame,
        activationActive: navigator.userActivation?.isActive === true,
      });

    const runEffect = (effect: AddonEffect) => {
      const { environmentId: target, addonId: id, threadId: on } = readLive().props;
      void runAddonEffect(target, id, effect, on === undefined ? {} : { threadId: on });
    };

    const link = attachMcpAppDocumentLink(
      frame,
      frameDocument.proof,
      (data) => host.receive(data),
      (reason) => {
        hostRef.current = null;
        host.dispose();
        setStopped(reason);
      },
    );

    const host = makeAddonViewHost({
      post: link.post,
      context: () => {
        const live = readLive();

        const context: Types.Mutable<AddonViewContext> = {
          addonId: live.props.addonId,
          viewId: live.props.viewId,
          slot: live.slot,
          theme: live.theme.appearance,
          isDesktop: isElectron,
        };

        // Absent, not undefined: the view may hand its context back as op input, which is JSON.
        if (live.props.threadId !== undefined) context.threadId = live.props.threadId;

        if (live.projectId !== undefined) context.projectId = live.projectId;

        return context;
      },
      callOp: async (op, input) => {
        const live = readLive();
        const request: Types.Mutable<AddonCallOpInput> = { addonId: live.props.addonId, op };

        if (input !== undefined) request.input = input;

        if (live.props.threadId !== undefined) request.threadId = live.props.threadId;

        const result = await live.callOp({
          environmentId: live.props.environmentId,
          input: request,
        });

        if (AsyncResult.isSuccess(result)) return { ok: true, data: result.value.data };

        // An AddonRequestError's message is the host's own text about the add-on, safe to show.
        return {
          ok: false,
          error:
            errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            m(msg("An error occurred.")),
        };
      },
      toast: (message) => runEffect({ kind: "toast", message }),
      copy: (text) => runEffect({ kind: "copy", text }),
      openExternal: (url) => runEffect({ kind: "openExternal", url }),
      takeUserGesture,
    });

    hostRef.current = host;
    host.setTheme(readLive().theme);
    host.setProps(readLive().viewProps);

    return () => {
      document.removeEventListener("pointerdown", onHostInput, true);
      document.removeEventListener("keydown", onHostInput, true);
      hostRef.current = null;
      host.dispose();
      link.dispose();
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes the server's props to the view in the iframe
  useEffect(() => {
    hostRef.current?.setProps(viewProps);
  }, [viewProps]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes theme changes to the view in the iframe
  useEffect(() => {
    hostRef.current?.setTheme(theme);
  }, [theme]);

  const className = cn("flex min-h-0 flex-1 flex-col", props.className);

  if (AsyncResult.isFailure(view)) {
    return (
      <div className={cn(className, "items-center justify-center p-6 text-center")}>
        <p className="text-muted-foreground text-sm">
          {errorDisplayMessage(squashAtomCommandFailure(view), m) ?? (
            <T>This add-on view could not load.</T>
          )}
        </p>
      </div>
    );
  }

  if (stopped !== null) {
    return (
      <div className={cn(className, "items-center justify-center p-6 text-center")}>
        <p className="text-muted-foreground text-sm">
          {stopped === "navigated" ? (
            <T>The view left its page and was stopped.</T>
          ) : (
            <T>The view could not start.</T>
          )}
        </p>
      </div>
    );
  }

  if (frameDocument === null) {
    return (
      <div
        className={cn(className, "items-center justify-center gap-2 text-muted-foreground text-sm")}
      >
        <Spinner size="sm" tone="muted" />
        <T>Loading</T>
      </div>
    );
  }

  return (
    <div className={className}>
      <iframe
        key={frameDocument.proof}
        ref={attachFrame}
        srcDoc={frameDocument.srcDoc}
        referrerPolicy="no-referrer"
        title={gt`Add-on view`}
        // Omitting allow-same-origin isolates the view from the app's page, storage and bridge.
        sandbox="allow-scripts allow-forms"
        className="block min-h-0 w-full flex-1 border-0"
        style={{ colorScheme: theme.appearance }}
      />
    </div>
  );
}
