// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// Native device connections share a host helper and private, atomically replaced permissions.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import {
  DesktopError,
  type DesktopAction,
  type DesktopCommandResult,
  type DeviceDesktopStatus,
} from "@t3tools/contracts/testDesktop";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { DesktopViewers } from "./DesktopViewers.ts";
import { DeviceGrant, pairingCode, type askHost } from "./DevicePermissions.ts";
import type { inspectDisplay, shareDisplay } from "./DeviceDisplay.ts";

type Host = {
  approve: typeof askHost;
  inspect: typeof inspectDisplay;
  share: typeof shareDisplay;
  now: () => number;
};

type Live = {
  viewers: DesktopViewers;
  share: Awaited<ReturnType<Host["share"]>>;
  abort: AbortController;
  display: string;
};

type Action = Extract<
  DesktopAction,
  {
    kind:
      | "deviceStatus"
      | "deviceAccess"
      | "deviceRequest"
      | "deviceApprove"
      | "deviceDeny"
      | "deviceRevoke"
      | "deviceConnect";
  }
>;

const grantsSchema = Schema.fromJsonString(Schema.Array(DeviceGrant));
const decode = Schema.decodeUnknownSync(grantsSchema);
const encode = Schema.encodeSync(grantsSchema);

const eligibleSubjects = new Set([
  "one-time-token",
  "cloud-connect",
  "administrative-bootstrap",
  "desktop-bootstrap",
]);

const eligible = (session: AuthenticatedSession) =>
  eligibleSubjects.has(session.subject) &&
  AuthStandardClientScopes.every((scope) => session.scopes.includes(scope));

const keyFor = (session: AuthenticatedSession) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([session.sessionId, session.subject, session.method]))
    .digest("hex");

// Never expose grant keys remotely. Their prefix is the host verification code.
const grantId = (grant: DeviceGrant) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([grant.key, grant.name]))
    .digest("hex");

export const connectKey = (thumbprint: string, approvedAt: number) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(["connect", thumbprint, approvedAt]))
    .digest("hex");

type Request = { id: string; name: string; key: string; expires: number; challenge: string };

const unavailable = () => new DesktopError({ reason: "unavailable" });

export class DeviceDesktop {
  private readonly path: string;
  private readonly host: Host;
  private live: Live | null = null;
  private readonly shutdown = new AbortController();
  private readonly permits = new Map<string, { key: string; display: string; expires: number }>();
  private pending: Promise<void> | null = null;
  private starting = false;
  private generation = 0;
  private failure = "";
  private readonly requests = new Map<string, Request>();

  private nextPrompt = 0;
  constructor(secretsDir: string, host: Host, vncDisplay?: number) {
    this.host = host;
    this.path = NodePath.join(
      secretsDir,
      vncDisplay === undefined ? "device-desktop.json" : `device-desktop-vnc-${vncDisplay}.json`,
    );
  }

  private expire() {
    for (const [key, request] of this.requests) {
      if (request.expires <= this.host.now()) this.requests.delete(key);
    }
  }

  private enqueue(key: string, name: string) {
    this.expire();

    if (this.requests.has(key)) return;

    if (this.requests.size >= 16) throw unavailable();
    this.requests.set(key, {
      key,
      name,
      id: NodeCrypto.randomUUID(),
      expires: this.host.now() + 300000,
      challenge: pairingCode(NodeCrypto.randomBytes(6).toString("hex")),
    });
  }

  // The MCP path can only queue a request for an existing Connect identity.
  async request(key: string, name: string, active: ReadonlySet<string>) {
    const generation = this.generation;
    const grants = await this.grants();

    if (
      generation !== this.generation ||
      this.pending ||
      this.shutdown.signal.aborted ||
      !active.has(key)
    )
      return "unavailable" as const;

    if (grants.some((g) => g.key === key)) return "trusted" as const;

    if (!grants.some((g) => g.approver && active.has(g.key))) return "unavailable" as const;
    this.enqueue(key, name);

    return "pending" as const;
  }

  private async grants() {
    try {
      return decode(await NodeFSP.readFile(this.path, "utf8"));
    } catch (error) {
      if (Predicate.isObject(error) && "code" in error && error.code === "ENOENT") return [];
      throw new DesktopError({ reason: "storage" });
    }
  }

  private async manage(key?: string, connect = false) {
    const grants = await this.grants();
    const code = key && !grants.some((g) => g.key === key) ? pairingCode(key) : "";

    if (!code && !grants.length) return;
    const decision = await this.host.approve({ code, grants, signal: this.shutdown.signal });

    if (!decision) return;
    let next: readonly DeviceGrant[];

    switch (decision.action) {
      case "trust":
        if (!key || !code || !decision.name.trim() || !(await this.host.inspect()).display) return;
        next = [...grants, { key, name: decision.name.trim(), connect }];
        break;
      case "toggleApprover":
        next = grants.map((g, i) =>
          i === decision.index && g.connect ? { ...g, approver: !g.approver } : g,
        );
        break;
      case "disable":
        next = [];
        break;
      case "revoke":
        next = grants.filter((_, i) => i !== decision.index);
    }

    this.requests.clear();
    await this.save(next);
  }

  private async save(next: readonly DeviceGrant[]) {
    this.shutdown.signal.throwIfAborted();
    const temp = this.path + "." + NodeCrypto.randomUUID() + ".tmp";

    try {
      await NodeFSP.writeFile(temp, encode(next), { mode: 0o600, flag: "wx" });
      await NodeFSP.rename(temp, this.path);
    } finally {
      await NodeFSP.rm(temp, { force: true });
    }
  }

  private exclusive(operation: () => Promise<void>) {
    this.generation++;
    this.permits.clear();
    this.failure = "";
    this.pending = operation()
      .catch(() => {
        this.failure = "Could not update Device Desktop. Check local permissions and host tools.";
      })
      .finally(() => {
        this.pending = null;
      });
  }

  async command(
    session: AuthenticatedSession,
    action: Action,
    approvedAt?: number,
    devices: ReadonlyMap<string, string> = new Map(),
  ): Promise<DesktopCommandResult> {
    const sessionKey = keyFor(session);

    const key =
      session.subject === "cloud-connect" &&
      session.method === "dpop-access-token" &&
      session.proofKeyThumbprint &&
      approvedAt !== undefined
        ? connectKey(session.proofKeyThumbprint, approvedAt)
        : sessionKey;

    const generation = this.generation;
    const code = pairingCode(key);

    let clients: DeviceDesktopStatus["clients"];
    let remote: DeviceDesktopStatus["remote"];
    let requests: DeviceDesktopStatus["requests"];

    const result = (
      status: DeviceDesktopStatus["status"],
      display = "",
      detail = "",
    ): DesktopCommandResult => {
      let device: DeviceDesktopStatus = { status, code, display, detail };

      if (clients) device = { ...device, clients };

      if (requests) device = { ...device, requests };

      if (remote) device = { ...device, remote, code: this.requests.get(key)?.challenge ?? code };

      return { device };
    };

    if (!eligible(session)) return result("denied");

    if (this.pending || this.starting || this.shutdown.signal.aborted) return result("busy");
    const [grants, output] = await Promise.all([this.grants(), this.host.inspect()]);

    if (
      this.pending ||
      this.starting ||
      this.shutdown.signal.aborted ||
      generation !== this.generation
    )
      return result("busy");
    const { display, detail } = output;

    if (!display && !grants.length) return result("unavailable", "", detail);
    const now = this.host.now();
    const approved = grants.some((g) => g.key === key);

    this.expire();
    const connected = devices.has(key);
    const approver = connected && grants.some((g) => g.key === key && g.approver);

    const canRequest =
      connected && !approved && grants.some((g) => g.approver && devices.has(g.key));

    if (action.kind === "deviceApprove" || action.kind === "deviceDeny") {
      if (!approver) return result("denied");
      const target = Array.from(this.requests.values()).find((r) => r.id === action.id);

      if (!target || target.key === key || !devices.has(target.key)) return result("denied");

      if (action.kind === "deviceApprove") {
        if (!display || this.live) return result("busy");

        if (
          target.challenge.replaceAll("-", "") !==
          action.code.toUpperCase().replaceAll("-", "").trim()
        ) {
          this.requests.delete(target.key);

          return result("denied");
        }

        if (grants.some((g) => g.key === target.key)) return result("denied");
        this.requests.delete(target.key);
        this.exclusive(() =>
          this.save([...grants, { key: target.key, name: target.name, connect: true }]),
        );
        await this.settled();
      } else {
        this.requests.delete(target.key);
      }

      return this.command(session, { kind: "deviceStatus" }, approvedAt, devices);
    }

    if (action.kind === "deviceRequest") {
      const name = devices.get(key);

      if (!canRequest || !name || !display) return result("denied");
      this.enqueue(key, name);
    }

    if (canRequest && display) remote = this.requests.has(key) ? "pending" : "available";

    if (approver)
      requests = Array.from(this.requests.values())
        .filter((r) => devices.has(r.key) && r.key !== key)
        .map(({ id, name }) => ({ id, name }));

    if (action.kind === "deviceRevoke") {
      if (!approved) return result("denied");
      const remaining = grants.filter((g) => grantId(g) !== action.id);

      if (remaining.length === grants.length) return result("unavailable");
      this.requests.clear();
      // Stop the shared stream and invalidate outstanding tickets before writing.
      const live = this.live;

      if (live) this.detach(live);
      this.exclusive(async () => {
        try {
          await this.save(remaining);
        } finally {
          await live?.share.stop();
        }
      });
      await this.settled();

      return this.command(session, { kind: "deviceStatus" }, approvedAt, devices);
    }

    if (approved)
      clients = grants.map((g) => ({ id: grantId(g), name: g.name, current: g.key === key }));

    if (action.kind === "deviceAccess") {
      if (this.live)
        return result("busy", display, "Disconnect sharing on the host before managing access.");

      if (now < this.nextPrompt)
        return result("busy", display, "Please wait before requesting access again.");
      this.nextPrompt = now + 5000;
      this.exclusive(() => this.manage(display ? key : undefined, connected));

      return result("busy", display);
    }

    if (!display) {
      const device: DeviceDesktopStatus = {
        status: "unavailable",
        display,
        code: "",
        detail: this.failure || detail,
        revokeOnly: true,
      };

      return { device: clients ? { ...device, clients } : device };
    }

    if (this.failure) return result("unavailable", display, this.failure);

    if (!approved) return result(grants.length ? "approval" : "disabled", display);

    if (action.kind !== "deviceConnect") return result("ready", display, detail);

    if (action.display !== display || (this.live && this.live.display !== display))
      return result("unavailable", display, "The display changed. Check again.");

    for (const [id, permit] of this.permits) {
      if (permit.expires <= now || permit.key === sessionKey) this.permits.delete(id);
    }

    const id = "device-" + NodeCrypto.randomUUID();
    this.permits.set(id, { key: sessionKey, display, expires: now + 30000 });

    return { ...result("ready", display), id };
  }

  private detach(live: Live) {
    this.live = null;
    live.viewers.close();
    live.abort.abort();
  }

  private end(live: Live, localStop = false) {
    if (this.live !== live) return;
    this.detach(live);
    this.exclusive(async () => {
      await live.share.stop();

      if (localStop && !this.shutdown.signal.aborted && (await this.host.inspect()).display)
        await this.manage();
    });
  }

  private async start(display: string) {
    this.starting = true;
    const abort = new AbortController();
    let live: Live | undefined;
    // Helpers name their capture path right after ready, before the viewers exist.
    let capturePath: string | undefined;

    try {
      const share = await this.host.share({
        display,
        signal: AbortSignal.any([abort.signal, this.shutdown.signal]),
        frame: (data) => live?.viewers.emit(data),
        capture: (path) => {
          capturePath = path;
          live?.viewers.capture(path);
        },
        ended: (localStop) => {
          if (live) this.end(live, localStop);
          else abort.abort();
        },
      });

      if (abort.signal.aborted || this.shutdown.signal.aborted) {
        await share.stop();
        throw unavailable();
      }

      const viewers = new DesktopViewers({
        input: (event) => share.input(event),
        stream: (active) => share.visible(active),
        changed: (count) => {
          if (live && !count) this.end(live);
        },
      });

      if (capturePath) viewers.capture(capturePath);
      live = { share, viewers, abort, display };
      this.live = live;

      return live;
    } catch (error) {
      abort.abort();
      throw error;
    } finally {
      this.starting = false;
    }
  }

  async attach(
    id: string,
    session: AuthenticatedSession,
    send: Parameters<DesktopViewers["join"]>[0],
  ) {
    const permit = this.permits.get(id);

    if (
      !eligible(session) ||
      !permit ||
      permit.key !== keyFor(session) ||
      this.shutdown.signal.aborted
    )
      throw unavailable();
    this.permits.delete(id);

    if (permit.expires <= this.host.now() || this.pending || this.starting) throw unavailable();
    // A still picture may be replayed as soon as a second viewer joins.
    // The session could have locked since its connection ticket was issued.
    const existing = this.live;

    if (existing && (await this.host.inspect()).display !== permit.display) throw unavailable();
    const live = existing ?? (await this.start(permit.display));

    if (live !== this.live || live.display !== permit.display) throw unavailable();
    const viewer = live.viewers.join(send, false);

    return {
      leave: viewer.leave,
      receive: (message: Schema.Json) => {
        if (this.live !== live) return;

        if (Predicate.isNumber(message)) return viewer.receive(message);

        if (!Predicate.isObject(message)) return;

        switch (message.type) {
          case "take":
          case "release":
          case "visible":
          case "video":
          case "ack":
          case "ping":
          case "key":
          case "pointer":
          case "wheel":
          case "text":
          case "releaseKeys":
            viewer.receive(message);
        }
      },
    };
  }

  async settled() {
    await this.pending;
  }

  async close() {
    this.shutdown.abort();
    this.permits.clear();

    if (this.live) this.end(this.live);
    await this.settled();
  }
}
