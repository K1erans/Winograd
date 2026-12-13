// @effect-diagnostics nodeBuiltinImport:off globalDate:off
// Native device connections share a host helper and private, atomically replaced permissions.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  AuthStandardClientScopes,
  DesktopError,
  type DesktopAction,
  type DesktopCommandResult,
  type DeviceDesktopStatus,
} from "@t3tools/contracts";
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

type Action = Extract<DesktopAction, { kind: "deviceStatus" | "deviceAccess" | "deviceConnect" }>;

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
  private nextPrompt = 0;
  constructor(secretsDir: string, host: Host) {
    this.host = host;
    this.path = NodePath.join(secretsDir, "device-desktop.json");
  }

  private async grants() {
    try {
      return decode(await NodeFSP.readFile(this.path, "utf8"));
    } catch (error) {
      if (Predicate.isObject(error) && "code" in error && error.code === "ENOENT") return [];
      throw new DesktopError({ reason: "storage" });
    }
  }

  private async manage(key?: string) {
    const grants = await this.grants();
    const code = key && !grants.some((g) => g.key === key) ? pairingCode(key) : "";

    if (!code && !grants.length) return;
    const decision = await this.host.approve({ code, grants, signal: this.shutdown.signal });

    if (!decision) return;
    let next: readonly DeviceGrant[];

    switch (decision.action) {
      case "trust":
        if (!key || !code || !decision.name.trim() || !(await this.host.inspect()).display) return;
        next = [...grants, { key, name: decision.name.trim() }];
        break;
      case "disable":
        next = [];
        break;
      case "revoke":
        next = grants.filter((_, i) => i !== decision.index);
    }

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

  async command(session: AuthenticatedSession, action: Action): Promise<DesktopCommandResult> {
    const key = keyFor(session);
    const generation = this.generation;
    const code = pairingCode(key);

    const result = (
      status: DeviceDesktopStatus["status"],
      display = "",
      detail = "",
    ): DesktopCommandResult => ({
      device: { status, code, display, detail },
    });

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

    if (action.kind === "deviceAccess") {
      if (this.live)
        return result("busy", display, "Disconnect sharing on the host before managing access.");

      if (now < this.nextPrompt)
        return result("busy", display, "Please wait before requesting access again.");
      this.nextPrompt = now + 5000;
      this.exclusive(() => this.manage(display ? key : undefined));

      return result("busy", display);
    }

    if (!display) {
      return {
        device: {
          status: "unavailable",
          display,
          code: "",
          detail: this.failure || detail,
          revokeOnly: true,
        },
      };
    }

    if (this.failure) return result("unavailable", display, this.failure);

    if (!approved) return result(grants.length ? "approval" : "disabled", display);

    if (action.kind !== "deviceConnect") return result("ready", display, detail);

    if (action.display !== display || (this.live && this.live.display !== display))
      return result("unavailable", display, "The display changed. Check again.");

    for (const [id, permit] of this.permits) {
      if (permit.expires <= now || permit.key === key) this.permits.delete(id);
    }

    const id = "device-" + NodeCrypto.randomUUID();
    this.permits.set(id, { key, display, expires: now + 30000 });

    return { ...result("ready", display), id };
  }

  private end(live: Live, localStop = false) {
    if (this.live !== live) return;
    this.live = null;
    live.viewers.close();
    live.abort.abort();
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

    try {
      const share = await this.host.share({
        display,
        signal: AbortSignal.any([abort.signal, this.shutdown.signal]),
        frame: (data) => live?.viewers.emit(data),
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
