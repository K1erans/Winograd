// @effect-diagnostics nodeBuiltinImport:off
// Use a private disposable secrets directory to exercise durable host permissions.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { AuthSessionId, AuthStandardClientScopes, type DesktopInput } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { DeviceDesktop } from "./DeviceDesktop.ts";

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
    share: async (args: { ended: () => void }) => {
      ended = args.ended;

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
    const stale = (await host.command(session, command)).id!;
    now += 60000;
    await expect(host.attach(stale, session, () => {})).rejects.toThrow();
    const id = (await host.command(session, command)).id!;
    await expect(host.attach(id, other, () => {})).rejects.toThrow();
    const viewer = await host.attach(id, session, (msg) => sent.push(msg));
    viewer.receive({ type: "visible", enabled: true });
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
