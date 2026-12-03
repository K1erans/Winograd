// @effect-diagnostics globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs inside the Electron UtilityProcess sync engine outside Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as C from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeForbidden = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.optional(Schema.String),
    requiredPermission: Schema.optional(Schema.String),
    requiredScope: Schema.optional(Schema.String),
  }),
);

const decodeTlsOrigins = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), tlsEnvironmentIds: Schema.Array(Schema.String) }),
  ),
);

type RejectReason = "invalid-url" | "tls-downgrade" | "environment-id-mismatch";

export type LocalMirrorRouteDecision =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly origin: string;
      readonly offline: false;
    }
  | { readonly ok: true; readonly changed: boolean; readonly origin: null; readonly offline: true }
  | { readonly ok: false; readonly reason: RejectReason; readonly message: string };

export type LocalMirrorWsAccessResult =
  | {
      readonly ok: true;
      readonly wsUrl: string;
      readonly origin: string;
      readonly readOnly: boolean;
    }
  | { readonly ok: false; readonly reason: "offline" | RejectReason; readonly message: string };

interface EnvRouteState {
  currentBaseUrl: string | null;
  hasUsedTls: boolean;
  offline: boolean;
  readOnly: boolean;
  lastTicketExpiresAtMillis: number | null;
}

const reject = <R extends string>(reason: R, message: string) => ({
  ok: false as const,
  reason,
  message,
});

function parseHttpBaseUrl(raw: string) {
  try {
    const u = new URL(raw);

    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const h = u.hostname.toLowerCase();

    return {
      normalized: raw.replace(/\/+$/, ""),
      isTls: u.protocol === "https:",
      isLoopback: h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]",
    };
  } catch {
    return null;
  }
}

export function createLocalMirrorConnectionManager(options: {
  readonly requestAccess: (r: {
    readonly environmentId: C.EnvironmentId;
    readonly method: "GET" | "PUT" | "POST" | "DELETE" | "WS";
    readonly path: string;
    readonly forceRefresh?: boolean | undefined;
  }) => Promise<C.DesktopLocalMirrorAccessCredentials | null>;
  readonly fetchFn: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly now?: (() => number) | undefined;
  readonly cacheRoot?: string | undefined;
}) {
  const now = options.now ?? (() => Date.now());
  const states = new Map<C.EnvironmentId, EnvRouteState>();
  const verifiedOrigins = new Set<string>();
  const persistedTlsEnvs = new Set<string>();

  const tlsStatePath = options.cacheRoot
    ? NodePath.join(options.cacheRoot, ".meta", "tls-origins.json")
    : null;

  if (tlsStatePath) {
    try {
      const dec = decodeTlsOrigins(NodeFS.readFileSync(tlsStatePath, "utf8"));

      if (Option.isSome(dec))
        for (const id of dec.value.tlsEnvironmentIds) persistedTlsEnvs.add(id);
    } catch {}
  }

  let persistTlsChain = Promise.resolve();

  const recordTls = (envId: C.EnvironmentId, state: EnvRouteState) => {
    state.hasUsedTls = true;

    if (persistedTlsEnvs.has(envId)) return;
    persistedTlsEnvs.add(envId);

    if (!tlsStatePath) return;
    const payload = JSON.stringify({ version: 1, tlsEnvironmentIds: [...persistedTlsEnvs].sort() });
    persistTlsChain = persistTlsChain
      .then(async () => {
        await NodeFSP.mkdir(NodePath.dirname(tlsStatePath), { recursive: true, mode: 0o700 });
        const tmp = `${tlsStatePath}.tmp-${NodeCrypto.randomUUID()}`;
        await NodeFSP.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
        await NodeFSP.rename(tmp, tlsStatePath).catch(() =>
          NodeFSP.unlink(tmp).catch(() => undefined),
        );
      })
      .catch(() => undefined);
  };

  const getState = (envId: C.EnvironmentId) => {
    let s = states.get(envId);

    if (!s) {
      s = {
        currentBaseUrl: null,
        hasUsedTls: persistedTlsEnvs.has(envId),
        offline: false,
        readOnly: false,
        lastTicketExpiresAtMillis: null,
      };
      states.set(envId, s);
    }

    return s;
  };

  const validateOrigin = (
    envId: C.EnvironmentId,
    state: EnvRouteState,
    rawBaseUrl: string,
    reportedEnvId?: C.EnvironmentId,
  ) => {
    if (reportedEnvId !== undefined && reportedEnvId !== envId)
      return reject(
        "environment-id-mismatch",
        `Refused Local Mirror route for mismatched environment '${reportedEnvId}'.`,
      );
    const parsed = parseHttpBaseUrl(rawBaseUrl);

    if (!parsed) return reject("invalid-url", `Invalid Local Mirror route URL '${rawBaseUrl}'.`);

    if (state.hasUsedTls && !parsed.isTls)
      return reject(
        "tls-downgrade",
        "Refused insecure HTTPS to HTTP downgrade for Local Mirror route switch.",
      );

    return { ok: true as const, ...parsed };
  };

  const requestAccess = async (
    envId: C.EnvironmentId,
    method: "GET" | "PUT" | "POST" | "DELETE" | "WS",
    path: string,
    forceRefresh: boolean,
  ) => {
    const state = getState(envId);

    const shouldRefresh =
      forceRefresh ||
      (state.lastTicketExpiresAtMillis !== null &&
        state.lastTicketExpiresAtMillis - now() <= 30_000);

    const access = await options
      .requestAccess({
        environmentId: envId,
        method,
        path,
        forceRefresh: shouldRefresh || undefined,
      })
      .catch(() => null);

    if (!access) {
      state.offline = true;

      return reject("offline", "No authenticated connection is available for this environment.");
    }

    const v = validateOrigin(envId, state, access.httpBaseUrl, access.environmentId);

    if (!v.ok) return v;
    [state.offline, state.currentBaseUrl, state.lastTicketExpiresAtMillis] = [
      false,
      v.normalized,
      access.expiresAtMillis,
    ];

    if (v.isTls) recordTls(envId, state);

    if (access.readOnly !== undefined) state.readOnly = access.readOnly;

    return { ok: true as const, access, origin: v.normalized, isLoopback: v.isLoopback, state };
  };

  const runFetch = async (
    input: {
      readonly environmentId: C.EnvironmentId;
      readonly method: "GET" | "PUT" | "POST" | "DELETE";
      readonly path: string;
      readonly headers?: Record<string, string> | undefined;
      readonly body?: BodyInit | Uint8Array | undefined;
      readonly signal?: AbortSignal | undefined;
    },
    forceRefresh: boolean,
  ) => {
    const acc = await requestAccess(input.environmentId, input.method, input.path, forceRefresh);

    if (!acc.ok) return acc;
    const headers = new Headers(input.headers);
    headers.set(C.LOCAL_MIRROR_TICKET_HEADER, acc.access.ticket);

    if (acc.access.dpopProof) headers.set("DPoP", acc.access.dpopProof);
    const init: RequestInit = { method: input.method, headers };

    if (input.body !== undefined)
      init.body = input.body instanceof Uint8Array ? Buffer.from(input.body) : input.body;

    if (input.signal) init.signal = input.signal;
    let response: Response;

    try {
      response = await options.fetchFn(`${acc.origin}${input.path}`, init);
    } catch (e) {
      if (input.signal?.aborted || (e instanceof Error && e.name === "AbortError")) throw e;
      acc.state.offline = true;

      return reject(
        "network-error",
        e instanceof Error ? e.message : "Network error during Local Mirror sync.",
      );
    }

    const respEnvId = response.headers.get(C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER)?.trim();
    const originKey = `${input.environmentId}\0${acc.origin}`;

    if (respEnvId && respEnvId !== input.environmentId)
      return reject(
        "environment-id-mismatch",
        `Remote server identity '${respEnvId}' does not match expected environment '${input.environmentId}'.`,
      );

    if (respEnvId === input.environmentId) verifiedOrigins.add(originKey);
    else if (response.status !== 401 && !acc.isLoopback && !verifiedOrigins.has(originKey))
      return reject(
        "environment-id-mismatch",
        `Remote server omitted required '${C.LOCAL_MIRROR_ENVIRONMENT_ID_HEADER}' identity header.`,
      );

    const writable = response.headers.get(C.LOCAL_MIRROR_WRITABLE_HEADER)?.trim();

    if (writable === "0") acc.state.readOnly = true;
    else if (writable === "1" && acc.access.readOnly !== true) acc.state.readOnly = false;

    return { ok: true as const, response, readOnly: acc.state.readOnly };
  };

  return {
    applyRouteUpdate: (input: C.DesktopLocalMirrorRouteUpdateInput): LocalMirrorRouteDecision => {
      const state = getState(input.environmentId);

      if (input.readOnly !== undefined) state.readOnly = input.readOnly;

      if (input.httpBaseUrl === null) {
        const changed = !state.offline || state.currentBaseUrl !== null;
        [state.offline, state.currentBaseUrl, state.lastTicketExpiresAtMillis] = [true, null, null];

        return { ok: true, changed, origin: null, offline: true };
      }

      const v = validateOrigin(
        input.environmentId,
        state,
        input.httpBaseUrl,
        input.verifiedEnvironmentId,
      );

      if (!v.ok) return v;
      const changed = state.offline || state.currentBaseUrl !== v.normalized;
      [state.offline, state.currentBaseUrl] = [false, v.normalized];

      if (v.isTls) recordTls(input.environmentId, state);

      if (changed) state.lastTicketExpiresAtMillis = null;

      return { ok: true, changed, origin: v.normalized, offline: false };
    },
    authedFetch: async (input: Parameters<typeof runFetch>[0]) => {
      const first = await runFetch(input, false);

      return !first.ok || first.response.status !== 401 ? first : runFetch(input, true);
    },
    resolveWebSocketUrl: async (
      envId: C.EnvironmentId,
      wsOpts?: { readonly forceRefresh?: boolean },
    ): Promise<LocalMirrorWsAccessResult> => {
      const acc = await requestAccess(
        envId,
        "WS",
        C.LOCAL_MIRROR_WS_ROUTE,
        wsOpts?.forceRefresh === true,
      );

      if (!acc.ok) return acc;
      const u = new URL(`${acc.origin.replace(/^http/i, "ws")}${C.LOCAL_MIRROR_WS_ROUTE}`);
      u.searchParams.set("wsTicket", acc.access.ticket);

      if (acc.access.dpopProof) u.searchParams.set("dpop", acc.access.dpopProof);

      return { ok: true, wsUrl: u.toString(), origin: acc.origin, readOnly: acc.state.readOnly };
    },
    inspectForbiddenScopeNarrowing: async (response: Response) => {
      if (response.status !== 403) return false;

      const dec = decodeForbidden(
        await response
          .clone()
          .json()
          .catch(() => null),
      );

      return (
        Option.isSome(dec) &&
        dec.value.code === undefined &&
        (dec.value.requiredPermission === C.AuthFilesystemWriteScope ||
          dec.value.requiredScope === C.AuthFilesystemWriteScope)
      );
    },
    flushPersistedTlsState: () => persistTlsChain,
    isReadOnly: (envId: C.EnvironmentId) => states.get(envId)?.readOnly === true,
    markReadOnly: (envId: C.EnvironmentId) => void (getState(envId).readOnly = true),
    isOffline: (envId: C.EnvironmentId) => states.get(envId)?.offline === true,
    markOffline: (envId: C.EnvironmentId) =>
      void ([getState(envId).offline, getState(envId).lastTicketExpiresAtMillis] = [true, null]),
    invalidateTicket: (envId: C.EnvironmentId) => {
      const s = states.get(envId);

      if (s) s.lastTicketExpiresAtMillis = null;
    },
  };
}
