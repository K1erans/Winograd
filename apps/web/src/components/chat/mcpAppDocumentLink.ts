import { MCP_APP_DOCUMENT_MESSAGE } from "@t3tools/shared/mcpApp";
import type { McpAppHost, McpAppHostOptions } from "@t3tools/client-runtime/mcp-apps";
import { Predicate } from "effect";

const MAX_UNCONFIRMED_MESSAGES = 256;

interface DocumentLink {
  // `null` until the frame's first message, `false` once that message was not the document's port.
  link: MessagePort | false | null;
  nextProbe: number;
  deliver: McpAppHost["receive"];
  onMissing: () => void;
  readonly unconfirmed: Map<number, unknown>;
}

// Kept per frame, not per host: a host that re-attaches to the same frame must not take the
// frame's next message for a first one.
const documentLinks = new WeakMap<HTMLIFrameElement, DocumentLink>();

/**
 * Ties the bridge to the frame's first document. A frame's window outlives its document, so the
 * bridge follows the port that document's bootstrap sends first, not the window. A frame whose
 * first message is anything else was served without the bootstrap and gets no bridge:
 * `onMissing` reports it and nothing is delivered or posted.
 */
export function attachMcpAppDocumentLink(
  frame: HTMLIFrameElement,
  deliver: McpAppHost["receive"],
  onMissing: () => void,
) {
  let state = documentLinks.get(frame);

  if (state === undefined) {
    state = { link: null, nextProbe: 0, deliver, onMissing, unconfirmed: new Map() };
    documentLinks.set(frame, state);
  }

  const current = state;
  current.deliver = deliver;
  current.onMissing = onMissing;

  const post: McpAppHostOptions["post"] = (message) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A MessagePort takes no target origin.
    if (current.link) current.link.postMessage({ message, origin: window.location.origin });
  };

  return {
    receive: (event: MessageEvent) => {
      if (event.source === null || event.source !== frame.contentWindow) return;

      if (current.link === false) return;

      if (current.link === null) {
        const port = event.data?.t3 === MCP_APP_DOCUMENT_MESSAGE ? (event.ports[0] ?? null) : null;

        if (port === null) {
          current.link = false;
          current.onMissing();

          return;
        }

        current.link = port;
        port.onmessage = (reply: MessageEvent) => {
          const probe: unknown = reply.data?.alive;

          if (!Predicate.isNumber(probe) || !current.unconfirmed.has(probe)) return;
          const data = current.unconfirmed.get(probe);
          current.unconfirmed.delete(probe);
          current.deliver(data);
        };

        return;
      }

      // Only the first document can answer, so a reply proves it sent this message.
      if (current.unconfirmed.size >= MAX_UNCONFIRMED_MESSAGES) return;
      current.unconfirmed.set(current.nextProbe, event.data);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A MessagePort takes no target origin.
      current.link.postMessage({ alive: current.nextProbe });
      current.nextProbe += 1;
    },
    post,
  };
}
