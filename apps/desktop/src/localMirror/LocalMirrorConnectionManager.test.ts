// @effect-diagnostics globalFetch:off -- Tests LocalMirrorConnectionManager with deterministic in-memory fetch/access doubles.
import {
  EnvironmentId,
  LOCAL_MIRROR_ENVIRONMENT_ID_HEADER,
  LOCAL_MIRROR_TICKET_HEADER,
  LOCAL_MIRROR_WRITABLE_HEADER,
  type DesktopLocalMirrorAccessCredentials,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createLocalMirrorConnectionManager } from "./LocalMirrorConnectionManager.ts";

const ENV_A = EnvironmentId.make("env-alpha");
const ENV_B = EnvironmentId.make("env-beta");
const BASE_NOW_MS = 1_700_000_000_000;

describe("LocalMirrorConnectionManager", () => {
  it("allows HTTP -> HTTPS upgrade and HTTPS -> HTTPS route switches, but strictly refuses HTTPS -> HTTP downgrade", () => {
    const manager = createLocalMirrorConnectionManager({
      requestAccess: async () => null,
      fetchFn: async () => new Response(null, { status: 200 }),
      now: () => BASE_NOW_MS,
    });

    // LAN HTTP -> Tailscale HTTPS upgrade succeeds
    const lan = manager.applyRouteUpdate({
      environmentId: ENV_A,
      httpBaseUrl: "http://192.168.1.50:3773",
      verifiedEnvironmentId: ENV_A,
    });

    expect(lan).toEqual({
      ok: true,
      changed: true,
      origin: "http://192.168.1.50:3773",
      offline: false,
    });

    const tailscale = manager.applyRouteUpdate({
      environmentId: ENV_A,
      httpBaseUrl: "https://workstation.tailnet.ts.net",
      verifiedEnvironmentId: ENV_A,
    });

    expect(tailscale).toEqual({
      ok: true,
      changed: true,
      origin: "https://workstation.tailnet.ts.net",
      offline: false,
    });

    // Tailscale HTTPS -> T3 Connect HTTPS switch succeeds
    const relay = manager.applyRouteUpdate({
      environmentId: ENV_A,
      httpBaseUrl: "https://relay.t3.codes/env/abc",
      verifiedEnvironmentId: ENV_A,
    });

    expect(relay).toEqual({
      ok: true,
      changed: true,
      origin: "https://relay.t3.codes/env/abc",
      offline: false,
    });

    // Going offline and coming back over plaintext HTTP is STILL refused
    const offline = manager.applyRouteUpdate({
      environmentId: ENV_A,
      httpBaseUrl: null,
    });

    expect(offline).toEqual({
      ok: true,
      changed: true,
      origin: null,
      offline: true,
    });

    const downgrade = manager.applyRouteUpdate({
      environmentId: ENV_A,
      httpBaseUrl: "http://192.168.1.50:3773",
      verifiedEnvironmentId: ENV_A,
    });

    expect(downgrade.ok).toBe(false);

    if (!downgrade.ok) {
      expect(downgrade.reason).toBe("tls-downgrade");
    }
  });

  it("refuses credentials or server responses whose environmentId mismatches the target environment", async () => {
    let fetchCalls = 0;

    const manager = createLocalMirrorConnectionManager({
      requestAccess: async () => ({
        httpBaseUrl: "https://box.tailnet.ts.net",
        ticket: "ticket-1",
        expiresAtMillis: BASE_NOW_MS + 300_000,
        environmentId: ENV_A,
      }),
      fetchFn: async () => {
        fetchCalls += 1;

        return new Response("ok", {
          status: 200,
          headers: { [LOCAL_MIRROR_ENVIRONMENT_ID_HEADER]: ENV_B },
        });
      },
      now: () => BASE_NOW_MS,
    });

    // Pre-flight route update mismatch is rejected immediately
    const routeReject = manager.applyRouteUpdate({
      environmentId: ENV_A,
      httpBaseUrl: "https://other.tailnet.ts.net",
      verifiedEnvironmentId: ENV_B,
    });

    expect(routeReject.ok).toBe(false);

    if (!routeReject.ok) {
      expect(routeReject.reason).toBe("environment-id-mismatch");
    }

    // Response header mismatch from an unexpected host is also rejected
    const res = await manager.authedFetch({
      environmentId: ENV_A,
      method: "POST",
      path: "/api/local-mirror/manifest",
    });

    expect(fetchCalls).toBe(1);
    expect(res.ok).toBe(false);

    if (!res.ok) {
      expect(res.reason).toBe("environment-id-mismatch");
    }
  });

  it("rotates expired 5-minute sync tickets proactively and retries once with forceRefresh on 401", async () => {
    let currentNow = BASE_NOW_MS;
    let mintCount = 0;

    const requests: Array<{ forceRefresh?: boolean }> = [];

    const manager = createLocalMirrorConnectionManager({
      requestAccess: async (req): Promise<DesktopLocalMirrorAccessCredentials> => {
        requests.push(req.forceRefresh !== undefined ? { forceRefresh: req.forceRefresh } : {});
        mintCount += 1;

        return {
          httpBaseUrl: "https://box.tailnet.ts.net",
          ticket: `ticket-${mintCount}`,
          expiresAtMillis: currentNow + 300_000,
          environmentId: ENV_A,
        };
      },
      fetchFn: async (_url, init) => {
        const headers = new Headers(init?.headers);
        const ticket = headers.get(LOCAL_MIRROR_TICKET_HEADER);

        if (ticket === "ticket-1") {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }

        return new Response("ok", {
          status: 200,
          headers: {
            [LOCAL_MIRROR_ENVIRONMENT_ID_HEADER]: ENV_A,
            [LOCAL_MIRROR_WRITABLE_HEADER]: "1",
          },
        });
      },
      now: () => currentNow,
    });

    // First request gets 401 with ticket-1 -> retries once with forceRefresh=true and succeeds with ticket-2
    const first = await manager.authedFetch({
      environmentId: ENV_A,
      method: "POST",
      path: "/api/local-mirror/manifest",
    });

    expect(first.ok).toBe(true);
    expect(requests).toEqual([{}, { forceRefresh: true }]);

    // Advance 4m 40s (within 30s expiry refresh margin of 5-min ticket) -> proactively requests forceRefresh
    currentNow += 280_000;

    const second = await manager.authedFetch({
      environmentId: ENV_A,
      method: "POST",
      path: "/api/local-mirror/manifest",
    });

    expect(second.ok).toBe(true);
    expect(requests[2]).toEqual({ forceRefresh: true });
  });

  it("refuses authedFetch and WebSocket resolution on HTTPS -> HTTP downgrade without touching the network", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response("ok", {
          status: 200,
          headers: { [LOCAL_MIRROR_ENVIRONMENT_ID_HEADER]: ENV_A },
        }),
    );

    let nextUrl = "https://box.tailnet.ts.net";

    const manager = createLocalMirrorConnectionManager({
      requestAccess: async () => ({
        httpBaseUrl: nextUrl,
        ticket: "ticket-tls",
        expiresAtMillis: BASE_NOW_MS + 300_000,
        environmentId: ENV_A,
      }),
      fetchFn: fetchSpy,
      now: () => BASE_NOW_MS,
    });

    const initial = await manager.authedFetch({
      environmentId: ENV_A,
      method: "GET",
      path: "/api/local-mirror/file?workspaceRoot=%2Frepo&relativePath=a.ts",
    });

    expect(initial.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Credentials attempt to point back to plaintext HTTP
    nextUrl = "http://192.168.1.50:3773";

    const downgradedFetch = await manager.authedFetch({
      environmentId: ENV_A,
      method: "GET",
      path: "/api/local-mirror/file?workspaceRoot=%2Frepo&relativePath=a.ts",
    });

    expect(downgradedFetch.ok).toBe(false);

    if (!downgradedFetch.ok) {
      expect(downgradedFetch.reason).toBe("tls-downgrade");
    }

    // Must never have issued the downgraded HTTP request
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const downgradedWs = await manager.resolveWebSocketUrl(ENV_A);
    expect(downgradedWs.ok).toBe(false);

    if (!downgradedWs.ok) {
      expect(downgradedWs.reason).toBe("tls-downgrade");
    }
  });

  it("detects read-only capability from credentials, response headers, and 403 scope-required narrowing", async () => {
    const manager = createLocalMirrorConnectionManager({
      requestAccess: async () => ({
        httpBaseUrl: "https://box.tailnet.ts.net",
        ticket: "ticket-ro",
        expiresAtMillis: BASE_NOW_MS + 300_000,
        environmentId: ENV_A,
        readOnly: true,
      }),
      fetchFn: async () =>
        new Response("ok", {
          status: 200,
          headers: {
            [LOCAL_MIRROR_ENVIRONMENT_ID_HEADER]: ENV_A,
            [LOCAL_MIRROR_WRITABLE_HEADER]: "0",
          },
        }),
      now: () => BASE_NOW_MS,
    });

    const res = await manager.authedFetch({
      environmentId: ENV_A,
      method: "GET",
      path: "/api/local-mirror/pack?workspaceRoot=%2Frepo",
    });

    expect(res.ok).toBe(true);
    expect(manager.isReadOnly(ENV_A)).toBe(true);

    // Scope-required 403 is distinguished from path-blocked 403
    const scopeDenied = new Response(
      JSON.stringify({ error: "forbidden", requiredPermission: "filesystem:write" }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    );

    expect(await manager.inspectForbiddenScopeNarrowing(scopeDenied)).toBe(true);

    const pathBlocked = new Response(
      JSON.stringify({
        error: "forbidden",
        code: "LocalMirrorPathBlockedError",
        message: "Blocked .git path",
      }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    );

    expect(await manager.inspectForbiddenScopeNarrowing(pathBlocked)).toBe(false);
  });
});
