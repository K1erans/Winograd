// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// Use a private disposable secrets directory to exercise durable host permissions.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { DesktopInput } from "@t3tools/contracts/testDesktop";
import { expect, it } from "vite-plus/test";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { DeviceDesktop, connectKey } from "./DeviceDesktop.ts";

const session: AuthenticatedSession = {
  sessionId: AuthSessionId.make("test-client"),
  subject: "one-time-token",
  method: "browser-session-cookie",
  scopes: AuthStandardClientScopes,
};

const other = { ...session, sessionId: AuthSessionId.make("other-client") };

it("requires a local grant and a fresh connection per session, releases control and stops sharing on disconnect", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "device-access-"));
  const inputs: DesktopInput[] = [];
  const sent: unknown[] = [];
  const display = "HEADLESS-1";
  let ended = () => {};
  let prompts = 0;
  let stops = 0;
  let now = 0;

  const options = {
    inspect: async () => ({ display, detail: "" }),
    approve: async () => {
      prompts++;

      return prompts === 1
        ? { action: "trust" as const, name: "Phone" }
        : { action: "disable" as const };
    },
    share: async (args: { ended: () => void; capture: (path: string) => void }) => {
      ended = args.ended;
      // Helpers name their capture path right after ready, before viewers exist.
      args.capture("portal");

      return {
        input: (event: DesktopInput) => inputs.push(event),
        visible: () => {},
        stop: async () => {
          stops++;
        },
      };
    },
    now: () => now,
  };

  const host = new DeviceDesktop(root, options);

  try {
    for (const invalid of [
      { ...session, subject: "mcp-client" },
      { ...session, scopes: [] },
      { ...session, subject: "cli" },
    ]) {
      expect((await host.command(invalid, { kind: "deviceAccess" })).device?.status).toBe("denied");
    }

    expect(prompts).toBe(0);
    const command = { kind: "deviceConnect", display } as const;
    expect((await host.command(session, command)).device?.status).toBe("disabled");
    await host.command(session, { kind: "deviceAccess" });
    await host.settled();
    expect((await host.command(other, command)).device?.status).toBe("approval");
    expect((await host.command(session, { ...command, display: "OTHER" })).id).toBeUndefined();

    const vnc = new DeviceDesktop(root, options, 99);

    try {
      expect((await vnc.command(session, command)).device?.status).toBe("disabled");
    } finally {
      await vnc.close();
    }

    const stale = (await host.command(session, command)).id!;
    now += 60000;
    await expect(host.attach(stale, session, () => {})).rejects.toThrow();
    const id = (await host.command(session, command)).id!;
    await expect(host.attach(id, other, () => {})).rejects.toThrow();
    const viewer = await host.attach(id, session, (msg) => sent.push(msg));
    viewer.receive({ type: "visible", enabled: true });
    viewer.receive({ type: "ping", time: 1 });
    expect(sent).toContainEqual(
      expect.objectContaining({ stats: expect.objectContaining({ capturePath: "portal" }) }),
    );
    await expect(host.attach(id, session, () => {})).rejects.toThrow();
    expect((await host.command(session, { kind: "deviceAccess" })).device?.status).toBe("busy");
    expect(prompts).toBe(1);
    viewer.receive({ type: "copy", generation: 1 });
    viewer.receive({ type: "resize", width: 1600, height: 900, generation: 1 });
    viewer.receive({ type: "paste", text: "private", generation: 1 });
    viewer.receive({ type: "key", code: "KeyK", down: true, generation: 1 });
    const pending = (await host.command(session, command)).id!;
    ended();
    await host.settled();
    expect(stops).toEqual(1);
    expect(sent).toContainEqual({ type: "gone" });
    viewer.receive({ type: "key", code: "KeyA", down: true, generation: 1 });
    expect(inputs).toEqual([{ type: "key", code: "KeyK", down: true }, { type: "releaseKeys" }]);
    await expect(host.attach(pending, session, () => {})).rejects.toThrow();
    await host.close();
    const restored = new DeviceDesktop(root, options);

    try {
      const resumed = (await restored.command(session, command)).id!;
      const live = await restored.attach(resumed, session, () => {});
      live.leave();
      await restored.settled();
      expect(stops).toBe(2);
      await restored.command(other, { kind: "deviceAccess" });
      await restored.settled();
      expect((await restored.command(session, command)).device?.status).toBe("disabled");
    } finally {
      await restored.close();
    }
  } finally {
    await host.close();
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it("ends every viewer before local management, then revokes only the selected grant", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "desktop-revoke-"));
  const display = "HEADLESS-1";
  const events: string[] = [];
  let now = 0;
  let disconnect = () => {};
  let available = true;

  const host = new DeviceDesktop(root, {
    inspect: async () => ({ display: available ? display : "", detail: "" }),
    approve: async ({ code, grants }) => {
      if (code) return { action: "trust", name: grants.length ? "Laptop" : "Phone" };

      events.push(...grants.map((grant) => grant.name));

      return { action: "revoke", index: 0 };
    },
    share: async ({ ended, frame }) => {
      disconnect = () => ended(true);

      return {
        input: () => {},
        visible: (enabled) => {
          if (enabled) frame(Uint8Array.of(1, 2));
        },
        stop: async () => {
          events.push("stop");
        },
      };
    },
    now: () => now,
  });

  try {
    for (const client of [session, other]) {
      await host.command(client, { kind: "deviceAccess" });
      await host.settled();
      now += 6000;
    }

    const connect = { kind: "deviceConnect", display } as const;

    for (const client of [session, other]) {
      if (client === other) {
        const stale = (await host.command(other, connect)).id!;
        available = false;
        const received: Uint8Array[] = [];
        await expect(
          host.attach(stale, other, (message) => {
            if (message instanceof Uint8Array) received.push(message);
          }),
        ).rejects.toThrow();
        expect(received).toEqual([]);
        available = true;
      }

      const permit = (await host.command(client, connect)).id!;

      const viewer = await host.attach(permit, client, (message) => {
        if (!(message instanceof Uint8Array) && message.type === "gone") events.push("gone");
      });

      viewer.receive({ type: "visible", enabled: true });
    }

    disconnect();
    expect((await host.command(session, connect)).device?.status).toBe("busy");
    await host.settled();
    expect(events).toEqual(["gone", "gone", "stop", "Phone", "Laptop"]);
    expect((await host.command(session, connect)).device?.status).toBe("approval");
    const pending = (await host.command(other, connect)).id!;
    available = false;
    expect((await host.command(other, connect)).device).toMatchObject({
      status: "unavailable",
      revokeOnly: true,
      code: "",
    });
    await host.command(session, { kind: "deviceAccess" });
    await host.settled();
    expect(events.at(-1)).toBe("Laptop");
    available = true;
    await expect(host.attach(pending, other, () => {})).rejects.toThrow();
    expect((await host.command(other, connect)).device?.status).toBe("disabled");
  } finally {
    await host.close();
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it("keeps Connect grants across sessions but isolates tickets and revokes active access", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "device-connect-"));

  const client: AuthenticatedSession = {
    ...session,
    subject: "cloud-connect",
    method: "dpop-access-token",
    proofKeyThumbprint: "first",
  };

  const renewed = { ...client, sessionId: other.sessionId };

  const second = {
    ...renewed,
    proofKeyThumbprint: "second",
    sessionId: AuthSessionId.make("second"),
  };

  let now = 0;
  let stops = 0;

  const host = new DeviceDesktop(root, {
    now: () => now,
    inspect: async () => ({ display: "test", detail: "" }),
    approve: async () => ({ action: "trust", name: now ? "Phone" : "Laptop" }),
    share: async () => ({
      input: () => {},
      visible: () => {},
      stop: async () => {
        stops++;
      },
    }),
  });

  const status = { kind: "deviceStatus" } as const;
  const connect = { kind: "deviceConnect", display: "test" } as const;

  try {
    await host.command(client, { kind: "deviceAccess" }, 1);
    await host.settled();
    const ticket = (await host.command(client, connect, 1)).id!;
    await expect(host.attach(ticket, renewed, () => {})).rejects.toThrow();
    const trusted = (await host.command(renewed, status, 1)).device!;
    expect(trusted.status).toBe("ready");
    expect(trusted.clients).toMatchObject([{ name: "Laptop", current: true }]);
    expect((await host.command(renewed, status, 2)).device?.status).toBe("approval");
    expect((await host.command(renewed, status)).device?.status).toBe("approval");
    expect((await host.command(second, status, 1)).device?.clients).toBeUndefined();
    const revoke = { kind: "deviceRevoke", id: trusted.clients![0]!.id } as const;
    expect((await host.command(second, revoke, 1)).device?.status).toBe("denied");
    now += 6000;
    await host.command(second, { kind: "deviceAccess" }, 1);
    await host.settled();
    const fresh = (await host.command(renewed, connect, 1)).id!;
    await host.attach(fresh, renewed, () => {});
    const pending = (await host.command(client, connect, 1)).id!;
    const after = (await host.command(second, revoke, 1)).device!;
    expect(stops).toBe(1);
    expect(after.clients).toMatchObject([{ name: "Phone", current: true }]);
    await expect(host.attach(pending, client, () => {})).rejects.toThrow();
    expect((await host.command(renewed, connect, 1)).device?.status).toBe("approval");
    expect(
      (await host.command(second, { kind: "deviceRevoke", id: after.clients![0]!.id }, 1)).device
        ?.status,
    ).toBe("disabled");
  } finally {
    await host.close();
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it("requires a host-designated Connect approver and a fresh, single-use device challenge", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "desktop-requests-"));

  const admin: AuthenticatedSession = {
    ...session,
    subject: "cloud-connect",
    method: "dpop-access-token",
    proofKeyThumbprint: "admin",
  };

  const phone = { ...admin, sessionId: other.sessionId, proofKeyThumbprint: "phone" };
  const adminKey = connectKey("admin", 1);
  const phoneKey = connectKey("phone", 1);

  const active = new Map([
    [adminKey, "Laptop"],
    [phoneKey, "Phone"],
  ]);

  let now = 0;

  const host = new DeviceDesktop(root, {
    now: () => now,
    inspect: async () => ({ display: "test", detail: "" }),
    share: async () => {
      throw new Error("never start sharing");
    },
    approve: async () =>
      now === 0 ? { action: "trust", name: "Laptop" } : { action: "toggleApprover", index: 0 },
  });

  const command = async (
    client: AuthenticatedSession,
    action: Parameters<DeviceDesktop["command"]>[1],
  ) => (await host.command(client, action, 1, active)).device!;

  const status = { kind: "deviceStatus" } as const;
  const request = { kind: "deviceRequest" } as const;
  const access = { kind: "deviceAccess" } as const;
  const queued = async () => (await command(admin, status)).requests![0]!;

  try {
    await command(admin, access);
    await host.settled();
    expect((await command(phone, request)).status).toBe("denied");
    now += 6000;
    await command(admin, access);
    await host.settled();
    expect(await host.request(phoneKey, "Phone", new Set(active.keys()))).toBe("pending");
    const pending = await command(phone, status);
    expect(pending.remote).toBe("pending");
    expect(pending.requests).toBeUndefined();
    const first = await queued();
    expect(first).toEqual({ id: expect.any(String), name: "Phone" });
    const approve = { kind: "deviceApprove", id: first.id, code: pending.code } as const;
    expect((await command(phone, approve)).status).toBe("denied");
    expect((await command({ ...admin, subject: "mcp-client" }, approve)).status).toBe("denied");
    expect((await command(admin, { ...approve, code: "invalid" })).status).toBe("denied");
    expect((await command(admin, approve)).status).toBe("denied");
    await command(phone, request);
    const expired = await queued();
    now += 300000;
    expect((await command(admin, { ...approve, id: expired.id })).status).toBe("denied");
    await command(phone, request);
    await command(admin, { kind: "deviceDeny", id: (await queued()).id });
    expect((await command(phone, status)).remote).toBe("available");
    const current = await command(phone, request);
    const confirm = { ...approve, id: (await queued()).id, code: current.code };
    active.delete(phoneKey);
    expect((await command(admin, confirm)).status).toBe("denied");
    active.set(phoneKey, "Phone");
    const result = await command(admin, confirm);
    expect(result.clients).toHaveLength(2);
    expect((await command(admin, confirm)).status).toBe("denied");
    const trusted = await command(phone, status);
    expect(trusted.status).toBe("ready");
    expect(trusted.requests).toBeUndefined();
  } finally {
    await host.close();
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
