// @effect-diagnostics nodeBuiltinImport:off -- Uses node:net IP classification to validate loopback proxy trust for X-Forwarded-Proto.
import * as NodeNet from "node:net";

import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { HttpServerRequest } from "effect/http";

function normalizePeerIp(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;

  const trimmed = raw
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/%.+$/, "");

  if (trimmed.length === 0) return undefined;

  return trimmed.toLowerCase().startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

function isLoopbackIp(ip: string): boolean {
  return ip === "::1" || (NodeNet.isIPv4(ip) && ip.startsWith("127."));
}

/**
 * Returns true when the request arrived over actual TLS (`protocol === "https"` or
 * `socket.encrypted`), or via `X-Forwarded-Proto: https` from a loopback proxy
 * (Tailscale Serve / local tunnel). Non-loopback plaintext sockets cannot spoof HTTPS.
 */
export function isRequestOverTls(request: HttpServerRequest.HttpServerRequest): boolean {
  if (request.protocol === "https") return true;

  const source = request.source;

  // SAFETY: NodeHttpServerRequest attaches IncomingMessage as `source`.
  const nodeReq =
    source && !Predicate.isFunction(source)
      ? (source as {
          readonly remoteAddress?: string | null;
          readonly socket?: {
            readonly encrypted?: boolean;
            readonly remoteAddress?: string | null;
          };
        })
      : undefined;

  if (nodeReq?.socket?.encrypted === true) return true;

  const forwardedProto = request.headers["x-forwarded-proto"]?.split(",")[0]?.trim().toLowerCase();

  if (forwardedProto !== "https") return false;

  const peerIp = normalizePeerIp(
    nodeReq?.socket?.remoteAddress ??
      nodeReq?.remoteAddress ??
      (Option.isOption(request.remoteAddress)
        ? Option.getOrUndefined(request.remoteAddress)
        : undefined),
  );

  if (peerIp !== undefined) return isLoopbackIp(peerIp);

  // Real Node socket without remoteAddress (e.g. destroyed) fails closed; synthetic web requests without socket allow test headers.
  return nodeReq?.socket === undefined;
}

/**
 * `HttpServerRequest.toURL` that honors `X-Forwarded-Proto: https` only from trusted
 * loopback TLS-terminating proxies (Tailscale Serve, tunnels) or real TLS sockets.
 */
export const requestUrl = (request: HttpServerRequest.HttpServerRequest): Option.Option<URL> =>
  HttpServerRequest.toURL(
    isRequestOverTls(request) && request.protocol !== "https"
      ? request.modify({ protocol: "https" })
      : request,
  );
