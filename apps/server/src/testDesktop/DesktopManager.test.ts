// @effect-diagnostics nodeBuiltinImport:off
// The guest adapter uses private Node file descriptors and staged copies on the same filesystem.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProjectId, ThreadId, type DesktopAction } from "@t3tools/contracts";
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
