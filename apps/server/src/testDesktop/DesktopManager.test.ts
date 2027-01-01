// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// The guest adapter uses private Node file descriptors and staged copies on the same filesystem.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopAction } from "@t3tools/contracts/testDesktop";
import { expect, it } from "vite-plus/test";
import { DesktopManager } from "./DesktopManager.ts";

it("deduplicates launches and expires detached guests without deleting kept desktops or snapshots", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "desktop-manager-"));
  const disks = new Set<string>();
  const stopping = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  let hold = false;

  const runtime = {
    inspect: async () => ({
      status: "ready" as const,
      log: "",
      source: "",
      location: "",
      download: "",
    }),
    setup: async () => {},
    removeSetup: async () => {},
    start: async ({ id }: { id: string }) => {
      disks.add(id);

      return {
        snapshot: async (copy: () => Promise<void>) => copy(),
        launch: async () => {},
        input: () => {},
        stream: () => {},
        stop: async () => {
          if (hold) {
            stopping.resolve();
            await stopped.promise;
          }
        },
      };
    },
    discard: async (id: string) => {
      disks.delete(id);
    },
    clone: async (_source: string, target: string) => {
      disks.add(target);
    },
    machines: false,
    importIso: async () => 0,
    receiveIso: async () => {},
    removeIso: async () => {},
  };

  const projectId = ProjectId.make("project");
  const context = { projectId, threadId: ThreadId.make("thread"), workspace: root };
  let now = 0;
  const manager = new DesktopManager(root, runtime, () => now);
  const execute = (action: DesktopAction) => manager.command(context, action);

  const launch = {
    kind: "launch",
    name: "Test",
    requestId: NodeCrypto.randomUUID(),
    idleHours: 1,
    launch: { kind: "empty" },
  } as const;

  try {
    await manager.init();
    const command = { kind: "command", command: "test", paths: ["."] } as const;
    const { manifest } = await execute({ kind: "plan", launch: command });

    if (!manifest) throw new Error("Missing manifest");
    await NodeFSP.writeFile(NodePath.join(root, "unreviewed.txt"), "new file");
    await expect(execute({ ...launch, launch: command, manifest })).rejects.toMatchObject({
      reason: "files",
    });
    const [{ id }, duplicate] = await Promise.all([execute(launch), execute(launch)]);
    expect(duplicate.id).toBe(id);

    if (!id) throw new Error("Missing desktop");
    await manager.settled(id);
    expect(disks.size).toBe(1);
    expect(manager.inventory()).toEqual([
      { id, name: launch.name, projectId, threadId: context.threadId, status: "running" },
    ]);
    expect(manager.state(ProjectId.make("other")).sessions).toEqual([]);
    await execute({ kind: "cancel", id });
    const viewer = manager.attach(id, () => {}, false);
    now += 3600001;
    await manager.expire();
    expect(disks.has(id)).toBe(true);
    const { id: snapshotId } = await execute({ kind: "snapshot", id, name: "Before" });

    if (!snapshotId) throw new Error("Missing snapshot");

    const { id: copy } = await execute({
      ...launch,
      snapshotId,
      requestId: NodeCrypto.randomUUID(),
    });

    if (!copy) throw new Error("Missing copy");
    await manager.settled(copy);
    await execute({ kind: "keep", id: copy });
    await expect(
      manager.command(
        { ...context, projectId: ProjectId.make("other") },
        { kind: "discard", id: copy },
      ),
    ).rejects.toThrow();
    viewer.leave();
    now += 3600001;
    hold = true;
    const expiring = manager.expire();
    await stopping.promise;
    expect(() => manager.attach(id, () => {}, false)).toThrow();
    stopped.resolve();
    await expiring;
    hold = false;
    expect(disks).toEqual(new Set([copy, snapshotId]));
    await manager.close();
    const next = new DesktopManager(root, runtime, () => now);
    await next.init();
    expect(next.state(projectId)).toMatchObject({
      sessions: [{ id: copy, status: "stopped", kept: true }],
      snapshots: [{ id: snapshotId }],
    });
    const temp = NodePath.join(root, "state", "desktops.json.new");
    await NodeFSP.mkdir(temp);
    await expect(
      next.command(context, { kind: "restore", id: copy, snapshotId }),
    ).rejects.toMatchObject({ reason: "storage" });
    expect(disks).toEqual(new Set([copy, snapshotId]));
    await expect(next.command(context, { kind: "resume", id: copy })).rejects.toMatchObject({
      reason: "storage",
    });
    expect(next.state(projectId).sessions[0]?.status).toBe("stopped");
    await NodeFSP.rmdir(temp);
    await next.command(context, { kind: "restore", id: copy, snapshotId });
    expect(disks.has(copy)).toBe(false);
    expect(disks.size).toBe(2);
    await next.command(context, { kind: "discard", id: copy });
    expect(disks).toEqual(new Set([snapshotId]));
    await next.close();
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

it("boots machine desktops and their snapshot copies with the same machine and never mixes them with Linux disks", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "desktop-machine-"));
  const booted = new Map<string, unknown>();
  const iso = NodePath.join(root, "setup.iso");
  await NodeFSP.writeFile(iso, "installer");

  const runtime = {
    inspect: async () => ({
      status: "ready" as const,
      log: "",
      source: "",
      location: "",
      download: "",
    }),
    setup: async () => {},
    removeSetup: async () => {},
    start: async ({ id, machine }: { id: string; machine?: unknown }) => {
      booted.set(id, machine);

      return {
        snapshot: async (copy: () => Promise<void>) => copy(),
        launch: async () => {},
        input: () => {},
        stream: () => {},
        stop: async () => {},
      };
    },
    discard: async () => {},
    clone: async () => {},
    machines: true,
    importIso: async (_id: string, source: string) => (await NodeFSP.stat(source)).size,
    receiveIso: async () => {},
    removeIso: async () => {},
  };

  const context = {
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make("thread"),
    workspace: root,
  };

  const manager = new DesktopManager(root, runtime);
  const execute = (action: DesktopAction) => manager.command(context, action);

  const launch = (name: string, extra: Partial<Extract<DesktopAction, { kind: "launch" }>> = {}) =>
    execute({
      kind: "launch",
      name,
      requestId: NodeCrypto.randomUUID(),
      idleHours: 1,
      launch: { kind: "empty" },
      ...extra,
    });

  try {
    const { id: isoId } = await execute({ kind: "addIso", path: "setup.iso" });

    if (!isoId) throw new Error("Missing image");

    const machine = {
      os: "windows",
      isoId,
      network: false,
      memoryMb: 4096,
      cpus: 2,
      diskGb: 64,
    } as const;

    const { id } = await launch("Windows", { machine });

    if (!id) throw new Error("Missing desktop");
    await manager.settled(id);
    expect(booted.get(id)).toEqual(machine);
    expect(manager.state(context.projectId).isos).toEqual([
      { id: isoId, name: "setup.iso", size: 9 },
    ]);
    await expect(execute({ kind: "deleteIso", isoId })).rejects.toMatchObject({ reason: "busy" });
    const { id: snapshotId } = await execute({ kind: "snapshot", id, name: "Installed" });

    if (!snapshotId) throw new Error("Missing snapshot");
    const { id: copy } = await launch("Copy", { snapshotId });

    if (!copy) throw new Error("Missing copy");
    await manager.settled(copy);
    expect(booted.get(copy)).toEqual(machine);
    const { id: linux } = await launch("Linux");

    if (!linux) throw new Error("Missing Linux desktop");
    await manager.settled(linux);
    expect(booted.get(linux)).toBeUndefined();
    await execute({ kind: "stop", id: linux });
    await expect(execute({ kind: "restore", id: linux, snapshotId })).rejects.toMatchObject({
      reason: "unavailable",
    });
    await manager.close();

    const next = new DesktopManager(root, runtime);
    await next.init();
    expect(next.state(context.projectId).snapshots[0]?.machine).toEqual(machine);
    await next.close();
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});
