// @effect-diagnostics globalFetch:off globalDate:off -- Runs inside the Electron UtilityProcess sync engine outside Effect runtime.
import {
  AuthFilesystemWriteScope,
  LOCAL_MIRROR_ENVIRONMENT_ID_HEADER,
  LOCAL_MIRROR_TICKET_HEADER,
  LOCAL_MIRROR_WRITABLE_HEADER,
  LOCAL_MIRROR_WS_ROUTE,
  type DesktopLocalMirrorAccessCredentials,
  type DesktopLocalMirrorRouteUpdateInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

const TICKET_REFRESH_MARGIN_MS = 30_000;

const ForbiddenScopePayloadSchema = Schema.Struct({
  error: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  requiredPermission: Schema.optional(Schema.String),
  requiredScope: Schema.optional(Schema.String),
});

const decodeForbiddenScopePayload = Schema.decodeUnknownOption(ForbiddenScopePayloadSchema);

export interface LocalMirrorConnectionAccessRequest {
  readonly environmentId: EnvironmentId;
  readonly method: "GET" | "PUT" | "POST" | "DELETE" | "WS";
  readonly path: string;
  readonly forceRefresh?: boolean;
}

export interface LocalMirrorConnectionManagerOptions {
  readonly requestAccess: (
    request: LocalMirrorConnectionAccessRequest,
  ) => Promise<DesktopLocalMirrorAccessCredentials | null>;
  readonly fetchFn: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly now?: () => number;
}

export type LocalMirrorRouteRejectionReason =
  | "invalid-url"
  | "tls-downgrade"
  | "environment-id-mismatch";

export type LocalMirrorRouteDecision =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly origin: string;
      readonly offline: false;
    }
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly origin: null;
      readonly offline: true;
    }
  | {
      readonly ok: false;
      readonly reason: LocalMirrorRouteRejectionReason;
      readonly message: string;
    };

export type LocalMirrorAuthedFetchResult =
  | {
      readonly ok: true;
      readonly response: Response;
      readonly readOnly: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "offline" | "network-error" | LocalMirrorRouteRejectionReason;
      readonly message: string;
    };

export type LocalMirrorWsAccessResult =
  | {
      readonly ok: true;
      readonly wsUrl: string;
      readonly origin: string;
      readonly readOnly: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "offline" | LocalMirrorRouteRejectionReason;
      readonly message: string;
    };

interface EnvironmentRouteState {
  currentBaseUrl: string | null;
  hasUsedTls: boolean;
  offline: boolean;
  readOnly: boolean;
  lastTicketExpiresAtMillis: number | null;
}

function normalizeHttpBaseUrl(
  raw: string,
): { readonly normalized: string; readonly isTls: boolean } | null {
  try {
    const parsed = new URL(raw);

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }

    return {
      normalized: raw.replace(/\/+$/, ""),
      isTls: parsed.protocol === "https:",
    };
  } catch {
    return null;
  }
}

function joinOriginAndPath(httpBaseUrl: string, pathAndQuery: string): string {
  return `${httpBaseUrl.replace(/\/+$/, "")}${pathAndQuery}`;
}

function toWebSocketUrl(httpBaseUrl: string, ticket: string, dpopProof?: string): string {
  const wsBase = httpBaseUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
  const url = new URL(`${wsBase}${LOCAL_MIRROR_WS_ROUTE}`);
  url.searchParams.set("wsTicket", ticket);

  if (dpopProof) {
    url.searchParams.set("dpop", dpopProof);
  }

  return url.toString();
}

/**
 * Enforces Local Mirror route-switch security invariants (`environmentId` verification,
 * strict HTTPS -> HTTP downgrade refusal), 5-minute sync ticket rotation, offline tracking,
 * and read-only scope detection per remote Environment.
 */
export function createLocalMirrorConnectionManager(options: LocalMirrorConnectionManagerOptions) {
  const now = options.now ?? (() => Date.now());
  const states = new Map<EnvironmentId, EnvironmentRouteState>();

  const getOrCreateState = (environmentId: EnvironmentId): EnvironmentRouteState => {
    let state = states.get(environmentId);

    if (!state) {
      state = {
        currentBaseUrl: null,
        hasUsedTls: false,
        offline: false,
        readOnly: false,
        lastTicketExpiresAtMillis: null,
      };
      states.set(environmentId, state);
    }

    return state;
  };

  const validateTargetOrigin = (
    environmentId: EnvironmentId,
    state: EnvironmentRouteState,
    rawBaseUrl: string,
    reportedEnvironmentId?: EnvironmentId,
  ):
    | { readonly ok: true; readonly normalized: string; readonly isTls: boolean }
    | {
        readonly ok: false;
        readonly reason: LocalMirrorRouteRejectionReason;
        readonly message: string;
      } => {
    if (reportedEnvironmentId !== undefined && reportedEnvironmentId !== environmentId) {
      return {
        ok: false,
        reason: "environment-id-mismatch",
        message: `Refused Local Mirror route for mismatched environment '${reportedEnvironmentId}'.`,
      };
    }

    const parsed = normalizeHttpBaseUrl(rawBaseUrl);

    if (parsed === null) {
      return {
        ok: false,
        reason: "invalid-url",
        message: `Invalid Local Mirror route URL '${rawBaseUrl}'.`,
      };
    }

    if (state.hasUsedTls && !parsed.isTls) {
      return {
        ok: false,
        reason: "tls-downgrade",
        message: "Refused insecure HTTPS to HTTP downgrade for Local Mirror route switch.",
      };
    }

    return { ok: true, normalized: parsed.normalized, isTls: parsed.isTls };
  };

  const applyRouteUpdate = (
    input: DesktopLocalMirrorRouteUpdateInput,
  ): LocalMirrorRouteDecision => {
    const state = getOrCreateState(input.environmentId);

    if (input.readOnly !== undefined) {
      state.readOnly = input.readOnly;
    }

    if (input.httpBaseUrl === null) {
      const changed = !state.offline || state.currentBaseUrl !== null;
      state.offline = true;
      state.currentBaseUrl = null;
      state.lastTicketExpiresAtMillis = null;

      return { ok: true, changed, origin: null, offline: true };
    }

    const validated = validateTargetOrigin(
      input.environmentId,
      state,
      input.httpBaseUrl,
      input.verifiedEnvironmentId,
    );

    if (!validated.ok) return validated;

    const changed = state.offline || state.currentBaseUrl !== validated.normalized;
    state.offline = false;
    state.currentBaseUrl = validated.normalized;

    if (validated.isTls) {
      state.hasUsedTls = true;
    }

    if (changed) {
      state.lastTicketExpiresAtMillis = null;
    }

    return {
      ok: true,
      changed,
      origin: validated.normalized,
      offline: false,
    };
  };

  const shouldForceRefreshTicket = (state: EnvironmentRouteState): boolean =>
    state.lastTicketExpiresAtMillis !== null &&
    state.lastTicketExpiresAtMillis - now() <= TICKET_REFRESH_MARGIN_MS;

  const requestValidatedAccess = async (
    environmentId: EnvironmentId,
    method: "GET" | "PUT" | "POST" | "DELETE" | "WS",
    path: string,
    forceRefresh: boolean,
  ): Promise<
    | {
        readonly ok: true;
        readonly access: DesktopLocalMirrorAccessCredentials;
        readonly normalizedOrigin: string;
        readonly state: EnvironmentRouteState;
      }
    | {
        readonly ok: false;
        readonly reason: "offline" | LocalMirrorRouteRejectionReason;
        readonly message: string;
      }
  > => {
    const state = getOrCreateState(environmentId);
    const shouldRefresh = forceRefresh || shouldForceRefreshTicket(state);

    const request: Types.Mutable<LocalMirrorConnectionAccessRequest> = {
      environmentId,
      method,
      path,
    };

    if (shouldRefresh) {
      request.forceRefresh = true;
    }

    const access = await options.requestAccess(request).catch(() => null);

    if (access === null) {
      state.offline = true;

      return {
        ok: false,
        reason: "offline",
        message: "No authenticated connection is available for this environment.",
      };
    }

    const validated = validateTargetOrigin(
      environmentId,
      state,
      access.httpBaseUrl,
      access.environmentId,
    );

    if (!validated.ok) return validated;

    state.offline = false;
    state.currentBaseUrl = validated.normalized;
    state.lastTicketExpiresAtMillis = access.expiresAtMillis;

    if (validated.isTls) {
      state.hasUsedTls = true;
    }

    if (access.readOnly === true) {
      state.readOnly = true;
    } else if (access.readOnly === false) {
      state.readOnly = false;
    }

    return { ok: true, access, normalizedOrigin: validated.normalized, state };
  };

  const executeSingleFetch = async (
    input: {
      readonly environmentId: EnvironmentId;
      readonly method: "GET" | "PUT" | "POST" | "DELETE";
      readonly path: string;
      readonly headers?: Record<string, string>;
      readonly body?: BodyInit | Uint8Array;
      readonly signal?: AbortSignal;
    },
    forceRefresh: boolean,
  ): Promise<LocalMirrorAuthedFetchResult> => {
    const accessResult = await requestValidatedAccess(
      input.environmentId,
      input.method,
      input.path,
      forceRefresh,
    );

    if (!accessResult.ok) return accessResult;

    const { access, normalizedOrigin, state } = accessResult;
    const headers = new Headers(input.headers);
    headers.set(LOCAL_MIRROR_TICKET_HEADER, access.ticket);

    if (access.dpopProof) {
      headers.set("DPoP", access.dpopProof);
    }

    const fetchInit: RequestInit = {
      method: input.method,
      headers,
    };

    if (input.body !== undefined) {
      fetchInit.body = input.body instanceof Uint8Array ? Buffer.from(input.body) : input.body;
    }

    if (input.signal !== undefined) {
      fetchInit.signal = input.signal;
    }

    let response: Response;

    try {
      response = await options.fetchFn(joinOriginAndPath(normalizedOrigin, input.path), fetchInit);
    } catch (error) {
      if (input.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw error;
      }

      state.offline = true;

      return {
        ok: false,
        reason: "network-error",
        message: error instanceof Error ? error.message : "Network error during Local Mirror sync.",
      };
    }

    const responseEnvId = response.headers.get(LOCAL_MIRROR_ENVIRONMENT_ID_HEADER)?.trim();

    if (
      responseEnvId !== undefined &&
      responseEnvId.length > 0 &&
      responseEnvId !== input.environmentId
    ) {
      return {
        ok: false,
        reason: "environment-id-mismatch",
        message: `Remote server identity '${responseEnvId}' does not match expected environment '${input.environmentId}'.`,
      };
    }

    const writableHeader = response.headers.get(LOCAL_MIRROR_WRITABLE_HEADER)?.trim();

    if (writableHeader === "0") {
      state.readOnly = true;
    } else if (writableHeader === "1" && access.readOnly !== true) {
      state.readOnly = false;
    }

    return { ok: true, response, readOnly: state.readOnly };
  };

  const authedFetch = async (input: {
    readonly environmentId: EnvironmentId;
    readonly method: "GET" | "PUT" | "POST" | "DELETE";
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: BodyInit | Uint8Array;
    readonly signal?: AbortSignal;
  }): Promise<LocalMirrorAuthedFetchResult> => {
    const first = await executeSingleFetch(input, false);

    if (!first.ok || first.response.status !== 401) {
      return first;
    }

    // Ticket may have expired (5-min TTL or sleep/wake skew): rotate once with forceRefresh.
    return executeSingleFetch(input, true);
  };

  const resolveWebSocketUrl = async (
    environmentId: EnvironmentId,
    wsOptions?: { readonly forceRefresh?: boolean },
  ): Promise<LocalMirrorWsAccessResult> => {
    const accessResult = await requestValidatedAccess(
      environmentId,
      "WS",
      LOCAL_MIRROR_WS_ROUTE,
      wsOptions?.forceRefresh === true,
    );

    if (!accessResult.ok) return accessResult;

    const { access, normalizedOrigin, state } = accessResult;

    return {
      ok: true,
      wsUrl: toWebSocketUrl(normalizedOrigin, access.ticket, access.dpopProof),
      origin: normalizedOrigin,
      readOnly: state.readOnly,
    };
  };

  const inspectForbiddenScopeNarrowing = async (response: Response): Promise<boolean> => {
    if (response.status !== 403) return false;

    const text = await response
      .clone()
      .text()
      .catch(() => "");

    if (text.length === 0) return false;

    let rawJson: unknown;

    try {
      rawJson = JSON.parse(text);
    } catch {
      return false;
    }

    const decoded = decodeForbiddenScopePayload(rawJson);

    if (Option.isNone(decoded)) return false;

    const payload = decoded.value;

    // Path/workspace fencing errors carry a `code` (e.g. LocalMirrorPathBlockedError), not scope denial.
    if (payload.code !== undefined) return false;

    return (
      payload.requiredPermission === AuthFilesystemWriteScope ||
      payload.requiredScope === AuthFilesystemWriteScope
    );
  };

  return {
    applyRouteUpdate,
    authedFetch,
    resolveWebSocketUrl,
    inspectForbiddenScopeNarrowing,
    isReadOnly: (environmentId: EnvironmentId) => states.get(environmentId)?.readOnly === true,
    markReadOnly: (environmentId: EnvironmentId) => {
      getOrCreateState(environmentId).readOnly = true;
    },
    isOffline: (environmentId: EnvironmentId) => states.get(environmentId)?.offline === true,
    markOffline: (environmentId: EnvironmentId) => {
      const state = getOrCreateState(environmentId);
      state.offline = true;
      state.lastTicketExpiresAtMillis = null;
    },
    invalidateTicket: (environmentId: EnvironmentId) => {
      const state = states.get(environmentId);

      if (state) {
        state.lastTicketExpiresAtMillis = null;
      }
    },
  };
}

export type LocalMirrorConnectionManager = ReturnType<typeof createLocalMirrorConnectionManager>;
