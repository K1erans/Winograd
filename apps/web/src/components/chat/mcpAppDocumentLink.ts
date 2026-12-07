import type { McpAppHost, McpAppHostOptions } from "@t3tools/client-runtime/mcp-apps";
import { MCP_APP_DOCUMENT_MESSAGE, MCP_APP_DOCUMENT_TIMEOUT_MS } from "@t3tools/shared/mcpApp";
import { Predicate } from "effect";

const MAX_UNCONFIRMED_MESSAGES = 256;

/** What the app host receives from the document, as its own contract defines it. */
type McpAppInboundMessage = Parameters<McpAppHost["receive"]>[0];

/** What the app host posts to the document, as its own contract defines it. */
type McpAppOutboundMessage = Parameters<McpAppHostOptions["post"]>[0];

export function attachMcpAppDocumentLink(
  frame: HTMLIFrameElement,
  proof: string,
  deliver: (data: McpAppInboundMessage) => void,
  onStop: (reason: "missing" | "navigated") => void,
) {
  let port: MessagePort | undefined;
  let disposed = false;
  let loaded = false;
  let handshakeTimeout: ReturnType<typeof setTimeout> | undefined;
  let nextProbe = 0;
  const unconfirmed = new Map<number, unknown>();

  const dispose = () => {
    disposed = true;
    clearTimeout(handshakeTimeout);
    window.removeEventListener("message", receive);
    frame.removeEventListener("load", onLoad);

    if (port !== undefined) {
      port.onmessage = null;
      port.close();
      port = undefined;
    }

    unconfirmed.clear();
  };

  const stop = (reason: "missing" | "navigated") => {
    dispose();
    onStop(reason);
  };

  const receive = (event: MessageEvent) => {
    if (disposed || event.source === null || event.source !== frame.contentWindow) return;

    if (port === undefined) {
      const candidate = event.ports[0];

      if (
        event.data?.t3 !== MCP_APP_DOCUMENT_MESSAGE ||
        event.data?.proof !== proof ||
        event.ports.length !== 1 ||
        candidate === undefined
      ) {
        for (const transferred of event.ports) transferred.close();
        stop("missing");

        return;
      }

      clearTimeout(handshakeTimeout);
      port = candidate;
      port.onmessage = (reply: MessageEvent) => {
        if (disposed) return;

        if (reply.data?.closed === true) {
          stop("navigated");

          return;
        }

        const probe: unknown = reply.data?.alive;

        if (!Predicate.isNumber(probe) || !unconfirmed.has(probe)) return;
        const data = unconfirmed.get(probe);
        unconfirmed.delete(probe);
        deliver(data);
      };

      return;
    }

    if (unconfirmed.size >= MAX_UNCONFIRMED_MESSAGES) return;
    unconfirmed.set(nextProbe, event.data);
    port.postMessage({ alive: nextProbe++ });
  };

  const onLoad = () => {
    if (loaded) {
      stop(port === undefined ? "missing" : "navigated");
    } else if (port === undefined) {
      // The bootstrap message and iframe load can arrive in either order.
      handshakeTimeout = setTimeout(() => stop("missing"), MCP_APP_DOCUMENT_TIMEOUT_MS);
    }

    loaded = true;
  };

  window.addEventListener("message", receive);
  frame.addEventListener("load", onLoad);

  return {
    dispose,
    post: (message: McpAppOutboundMessage) => {
      port?.postMessage({ message, origin: window.location.origin });
    },
  };
}
