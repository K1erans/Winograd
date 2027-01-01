// oxlint-disable effecttsgo/global-timers -- Desktop stream and device timers run outside the Effect runtime.
// Guest log callbacks arrive outside Effect and share a single throttled publication timer.
// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// The guest adapter uses private Node file descriptors and staged copies on the same filesystem.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DesktopError,
  DesktopIso,
  DesktopSession,
  DesktopSnapshot,
  type DesktopAction,
  type DesktopCommandResult,
  type DesktopHost,
  type DesktopLaunch,
  type DesktopMachine,
  type DesktopState,
} from "@t3tools/contracts/testDesktop";
import * as Schema from "effect/Schema";
import type { createDesktopRuntime } from "./runtime/index.ts";
import { DesktopViewers } from "./DesktopViewers.ts";
import { planDesktopFiles, withDesktopFiles } from "./DesktopFiles.ts";

type Runtime = ReturnType<typeof createDesktopRuntime>;

type Guest = Awaited<ReturnType<Runtime["start"]>>;

type Scope = { threadId: ThreadId; projectId: ProjectId; workspace: string };

type Live = { guest: Guest; viewers: DesktopViewers };

type Files = Awaited<ReturnType<typeof planDesktopFiles>>;

const Catalog = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      ...DesktopSession.fields,
      requestId: Schema.String,
      diskId: Schema.optionalKey(DesktopSession.fields.id),
    }),
  ),
  snapshots: Schema.Array(DesktopSnapshot),
  isos: Schema.optionalKey(Schema.Array(DesktopIso)),
});

type Entry = (typeof Catalog.Type)["sessions"][number];

const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(Catalog));
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(Catalog));
const unavailable = () => new DesktopError({ reason: "unavailable" });
const busy = () => new DesktopError({ reason: "busy" });
const storage = () => new DesktopError({ reason: "storage" });

const title = (
  launch: DesktopLaunch,
  manifest?: string,
  machine?: DesktopMachine,
  iso?: string,
) => {
  const revision = manifest ? " · " + manifest.slice(0, 8) : "";

  if (machine)
    return (
      { windows: "Windows", linux: "Linux", other: "Machine" }[machine.os] +
      (iso ? " · " + iso : "")
    );

  switch (launch.kind) {
    case "empty":
      return "Linux";
    case "build":
      return launch.path + revision;
    case "command":
      return (launch.command.split(/\s+/)[0]?.slice(0, 128) || "Linux") + revision;
  }
};

function withMachine<T extends object>(value: T, machine: DesktopMachine | undefined) {
  if (!machine) return value;

  return { ...value, machine };
}

const logLine = (previous: string, line: string) =>
  (previous + "\n" + line.slice(-1000)).trim().slice(-2000);

export class DesktopManager {
  private host: DesktopHost = {
    status: "missing",
    source: "",
    location: "",
    download: "",
    log: "",
  };
  private readonly sessions = new Map<string, Entry>();
  private readonly snapshots = new Map<string, DesktopSnapshot>();
  private readonly isos = new Map<string, DesktopIso>();
  private readonly retries = new Map<
    string,
    { launch: DesktopLaunch; files: Files; create: boolean }
  >();
  private readonly stopping = new Set<string>();
  private readonly running = new Map<string, Live>();
  private readonly starting = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private readonly subscribers = new Set<() => void>();
  private installation?: { abort: AbortController; done: Promise<void> } | undefined;
  private readonly directory: string;
  private readonly catalog: string;
  private serial = Promise.resolve();
  private initialized?: Promise<void> | undefined;
  private closing = false;
  private publishTimer?: NodeJS.Timeout | undefined;

  private readonly runtime: Runtime;
  private readonly now: () => number;
  constructor(root: string, runtime: Runtime, now: () => number = Date.now) {
    this.runtime = runtime;
    this.now = now;
    this.directory = NodePath.join(root, "state");
    this.catalog = NodePath.join(this.directory, "desktops.json");
  }

  init() {
    return (this.initialized ??= this.load().catch(() => {
      this.initialized = undefined;
      throw storage();
    }));
  }

  private async load() {
    this.host = await this.runtime.inspect();

    const stored = await NodeFSP.readFile(this.catalog, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw storage();
      },
    );

    if (stored === null) return;
    const { sessions, snapshots, isos = [] } = decodeCatalog(stored);

    for (const snapshot of snapshots) this.snapshots.set(snapshot.id, snapshot);

    for (const iso of isos) this.isos.set(iso.id, iso);

    for (const entry of sessions) {
      this.sessions.set(entry.id, {
        ...entry,
        status: "stopped",
        viewers: 0,
        recording: false,
        expiresAt: entry.kept ? null : (entry.expiresAt ?? this.deadline(entry)),
        log:
          entry.status === "running" || entry.status === "starting"
            ? "Host restarted. Only saved disk changes can be recovered."
            : entry.log,
      });
    }
  }

  private deadline(entry: Entry) {
    return this.now() + entry.idleHours * 3600000;
  }

  private async save(replacement?: Entry) {
    const data = encodeCatalog({
      sessions: Array.from(this.sessions.values(), (entry) =>
        replacement?.id === entry.id ? replacement : entry,
      ),
      snapshots: Array.from(this.snapshots.values()),
      isos: Array.from(this.isos.values()),
    });

    const temporary = this.catalog + ".new";

    try {
      await NodeFSP.mkdir(this.directory, { recursive: true, mode: 0o700 });
      await NodeFSP.writeFile(temporary, data, { mode: 0o600 });
      await NodeFSP.rename(temporary, this.catalog);
    } catch {
      throw storage();
    }
  }

  // Only catalog mutations serialize. Setup and guest boot run outside the
  // queue so a slow boot cannot prevent cancellation or another viewer joining.
  private exclusive<T>(run: () => Promise<T>) {
    const result = this.serial.then(run);
    this.serial = result.then(
      () => {},
      () => {},
    );

    return result;
  }

  private publish() {
    for (const notify of this.subscribers) notify();
  }

  private update(id: string, patch: Partial<DesktopSession>) {
    const current = this.sessions.get(id);

    if (!current) return;
    this.sessions.set(id, { ...current, ...patch });
    this.publish();
  }

  private log(id: string | null, line: string) {
    if (this.closing) return;

    if (id === null) this.host = { ...this.host, log: logLine(this.host.log, line) };
    else {
      const current = this.sessions.get(id);

      if (current) this.sessions.set(id, { ...current, log: logLine(current.log, line) });
    }

    this.publishTimer ??= setTimeout(() => {
      this.publishTimer = undefined;
      this.publish();
    }, 250);
  }

  inventory() {
    return Array.from(this.sessions.values(), ({ id, name, projectId, threadId, status }) => ({
      id,
      name,
      projectId,
      threadId,
      status,
    }));
  }

  state(projectId: ProjectId): DesktopState {
    const state = {
      host: this.host,
      sessions: Array.from(this.sessions.values()).filter((entry) => entry.projectId === projectId),
      snapshots: Array.from(this.snapshots.values()).filter(
        (entry) => entry.projectId === projectId,
      ),
    };

    if (!this.runtime.machines) return state;

    return { ...state, isos: Array.from(this.isos.values()) };
  }

  subscribe(notify: () => void) {
    this.subscribers.add(notify);
    notify();

    return () => {
      this.subscribers.delete(notify);
    };
  }

  private setup() {
    if (this.installation || this.host.status === "ready") return;

    if (this.host.status === "unavailable") throw unavailable();
    const abort = new AbortController();
    this.host = { ...this.host, status: "installing", log: "Preparing Linux desktop…" };
    this.publish();

    const done = this.runtime
      .setup(abort.signal, (line) => this.log(null, line))
      .then(() => this.runtime.inspect())
      .then((host) => {
        this.host = host;
      })
      .catch(() => {
        this.host = {
          ...this.host,
          status: abort.signal.aborted ? "missing" : "failed",
          log: logLine(
            this.host.log,
            abort.signal.aborted
              ? "Setup cancelled."
              : "Setup failed. Check Podman, the network and disk space.",
          ),
        };
      })
      .finally(() => {
        this.installation = undefined;
        this.publish();
      });

    this.installation = { abort, done };
  }

  private live(id: string, guest: Guest) {
    const viewers = new DesktopViewers(
      {
        input: (event) => {
          guest.input(event);

          if (event.type === "resize") {
            this.update(id, { width: event.width, height: event.height });
            this.persist();
          }
        },
        stream: (visible, audio) => guest.stream(visible, audio),
        changed: (count, recording) => {
          const entry = this.sessions.get(id);

          if (!entry || (entry.viewers === count && entry.recording === recording)) return;
          this.update(id, {
            viewers: count,
            recording,
            expiresAt: entry.kept || count > 0 || recording ? null : this.deadline(entry),
          });
          this.persist();
        },
      },
      this.now,
    );

    viewers.capture("virtual");

    this.running.set(id, { guest, viewers });
  }

  private persist() {
    void this.exclusive(() => this.save()).catch(() => {
      this.host = { ...this.host, log: "Unable to save desktop metadata. Check the host disk." };
      this.publish();
    });
  }

  private exited(id: string, guest: Guest) {
    const live = this.running.get(id);

    if (live?.guest !== guest) return;
    this.running.delete(id);
    live.viewers.close();
    this.update(id, { status: "stopped" });
    this.persist();
  }

  private async start(id: string, launch: DesktopLaunch, files: Files, create: boolean) {
    const entry = this.sessions.get(id);

    if (!entry || this.host.status !== "ready") throw unavailable();

    if (this.starting.has(id) || this.running.has(id)) throw busy();

    if (this.starting.size + this.running.size >= 4) throw new DesktopError({ reason: "limit" });
    const abort = new AbortController();

    const starting = {
      ...entry,
      status: "starting" as const,
      expiresAt: entry.kept ? null : this.deadline(entry),
      log: "Starting Linux…",
    };

    await this.save(starting);
    this.update(id, starting);
    let guest: Guest | undefined;
    let exited = false;

    const done = this.runtime
      .start({
        id: entry.diskId ?? id,
        create,
        width: entry.width,
        height: entry.height,
        machine: entry.machine,
        signal: abort.signal,
        log: (line) => this.log(id, line),
        emit: (message) => this.running.get(id)?.viewers.emit(message),
        exited: () => {
          exited = true;

          if (guest) this.exited(id, guest);
        },
      })
      .then(async (running) => {
        guest = running;

        if (exited || abort.signal.aborted) {
          if (!exited) await running.stop();
          throw unavailable();
        }

        this.retries.delete(id);
        this.live(id, running);

        if (launch.kind !== "empty") {
          await withDesktopFiles(this.directory, files, (copies) => running.launch(launch, copies));
        }
      })
      .catch(() => {
        if (!guest && !abort.signal.aborted) this.retries.set(id, { launch, files, create });
        this.log(
          id,
          abort.signal.aborted
            ? "Launch cancelled."
            : "Launch failed. Check the host and selected files.",
        );
      })
      .finally(() => {
        this.starting.delete(id);
        this.update(id, {
          status: this.running.has(id) ? "running" : abort.signal.aborted ? "stopped" : "failed",
        });
        this.persist();
      });

    this.starting.set(id, { abort, done });
  }

  private addIso(iso: DesktopIso) {
    return this.exclusive(async () => {
      // Earlier checks ran before a long transfer, so concurrent uploads can pass them together.
      if (this.isos.size >= 50) {
        await this.runtime.removeIso(iso.id);
        throw new DesktopError({ reason: "limit" });
      }

      this.isos.set(iso.id, iso);

      try {
        await this.save();
      } catch (error) {
        this.isos.delete(iso.id);
        await this.runtime.removeIso(iso.id);
        throw error;
      }

      this.publish();
    });
  }

  // Uploads stream outside the catalog queue so a large image never blocks other actions.
  async uploadIso(name: string, size: number, body: AsyncIterable<Uint8Array>) {
    await this.init();

    if (!this.runtime.machines || this.closing) throw unavailable();

    if (this.isos.size >= 50) throw new DesktopError({ reason: "limit" });
    const id = NodeCrypto.randomUUID();

    await this.runtime.receiveIso(id, size, body).catch(() => {
      throw new DesktopError({ reason: "files" });
    });
    await this.addIso({ id, name, size });

    return id;
  }

  async settled(id: string) {
    await this.starting.get(id)?.done;
  }

  private async stop(id: string) {
    this.stopping.add(id);

    try {
      this.starting.get(id)?.abort.abort();
      await this.settled(id);
      const live = this.running.get(id);

      if (live) {
        await live.guest.stop();
        this.exited(id, live.guest);
      }

      this.update(id, { status: "stopped" });
    } finally {
      this.stopping.delete(id);
    }
  }

  private async discard(id: string) {
    await this.stop(id);
    await this.runtime.discard(this.sessions.get(id)?.diskId ?? id);
    this.retries.delete(id);
    this.sessions.delete(id);
    await this.save();
    this.publish();
  }

  async expire() {
    for (const entry of this.sessions.values()) {
      if (entry.expiresAt === null || entry.expiresAt > this.now()) continue;
      await this.exclusive(async () => {
        const current = this.sessions.get(entry.id);

        if (
          !current ||
          current.kept ||
          current.viewers ||
          current.recording ||
          current.status === "starting" ||
          current.expiresAt === null ||
          current.expiresAt > this.now()
        )
          return;
        await this.discard(entry.id);
      });
    }
  }

  attach(id: string, send: Parameters<DesktopViewers["join"]>[0], watch: boolean) {
    const live = this.running.get(id);

    if (
      !live ||
      this.closing ||
      this.stopping.has(id) ||
      this.sessions.get(id)?.status !== "running"
    )
      throw unavailable();

    return live.viewers.join(send, watch);
  }

  async command(context: Scope, action: DesktopAction): Promise<DesktopCommandResult> {
    await this.init();
    const { threadId, projectId, workspace } = context;

    const files = async (launch: DesktopLaunch) =>
      planDesktopFiles(workspace, launch).catch(() => {
        throw new DesktopError({ reason: "files" });
      });

    let selected: Files = [];

    if (action.kind === "plan" || action.kind === "launch" || action.kind === "restart") {
      selected = await files(action.launch);

      const manifest = NodeCrypto.createHash("sha256")
        .update(JSON.stringify([workspace, action.launch, selected]))
        .digest("hex");

      if (action.kind === "plan") return { files: selected.map((file) => file.path), manifest };

      if (action.launch.kind !== "empty" && action.manifest !== manifest)
        throw new DesktopError({ reason: "files" });
    }

    // A host copy can take minutes without reflinks, so it stays outside the catalog queue.
    if (action.kind === "addIso") {
      if (!this.runtime.machines || this.closing) throw unavailable();

      if (this.isos.size >= 50) throw new DesktopError({ reason: "limit" });
      const id = NodeCrypto.randomUUID();
      const source = NodePath.resolve(workspace, action.path);

      const size = await this.runtime.importIso(id, source).catch(() => {
        throw new DesktopError({ reason: "files" });
      });

      await this.addIso({ id, name: NodePath.basename(source).slice(0, 128), size });

      return { id };
    }

    return this.exclusive(async () => {
      if (this.closing) throw unavailable();

      const snapshotFor = (id: string) => {
        const snapshot = this.snapshots.get(id);

        if (!snapshot || snapshot.projectId !== projectId) throw unavailable();

        return snapshot;
      };

      switch (action.kind) {
        case "deviceStatus":
        case "deviceRequest":
        case "deviceApprove":
        case "deviceDeny":
        case "deviceRevoke":
        case "deviceAccess":
        case "deviceConnect":
          throw unavailable();
        case "setup":
          this.setup();

          return {};
        case "cancelSetup":
          this.installation?.abort.abort();

          return {};
        case "removeSetup":
          if (this.installation || this.running.size || this.starting.size) throw busy();
          await this.runtime.removeSetup(this.sessions.size > 0 || this.snapshots.size > 0);
          this.host = await this.runtime.inspect();
          this.publish();

          return {};
        case "deleteIso": {
          const iso = this.isos.get(action.isoId);

          if (!iso) throw unavailable();

          for (const entry of this.sessions.values()) {
            if (
              entry.machine?.isoId === iso.id &&
              entry.status !== "stopped" &&
              entry.status !== "failed"
            )
              throw busy();
          }

          this.isos.delete(iso.id);
          await this.save();
          await this.runtime.removeIso(iso.id);
          this.publish();

          return {};
        }

        case "deleteSnapshot":
          snapshotFor(action.snapshotId);
          await this.runtime.discard(action.snapshotId);
          this.snapshots.delete(action.snapshotId);
          await this.save();
          this.publish();

          return {};
        case "launch": {
          for (const prior of this.sessions.values()) {
            if (
              prior.requestId === action.requestId &&
              prior.threadId === threadId &&
              prior.projectId === projectId
            )
              return { id: prior.id };
          }

          if (this.host.status !== "ready") throw unavailable();

          if (this.sessions.size >= 100 || this.starting.size + this.running.size >= 4)
            throw new DesktopError({ reason: "limit" });
          const snapshot = action.snapshotId ? snapshotFor(action.snapshotId) : undefined;

          const machine = snapshot ? snapshot.machine : action.machine;

          if (
            machine &&
            (!this.runtime.machines ||
              action.launch.kind !== "empty" ||
              (!snapshot && machine.isoId && !this.isos.has(machine.isoId)))
          )
            throw unavailable();
          const id = NodeCrypto.randomUUID();

          if (snapshot) await this.runtime.clone(snapshot.id, id);

          const session: Entry = {
            id,
            threadId,
            projectId,
            requestId: action.requestId,
            name: action.name,
            build:
              snapshot && action.launch.kind === "empty"
                ? snapshot.build
                : title(
                    action.launch,
                    action.manifest,
                    machine,
                    machine?.isoId ? this.isos.get(machine.isoId)?.name : undefined,
                  ),
            width: snapshot?.width ?? (machine ? 1280 : 1920),
            height: snapshot?.height ?? (machine ? 800 : 1080),
            status: "stopped",
            kept: false,
            idleHours: action.idleHours,
            viewers: 0,
            recording: false,
            expiresAt: null,
            log: "",
          };

          this.sessions.set(id, withMachine(session, machine));

          try {
            await this.start(id, action.launch, selected, !snapshot);
          } catch (error) {
            this.sessions.delete(id);

            if (snapshot) await this.runtime.discard(id);
            this.publish();
            throw error;
          }

          return { id };
        }
      }

      const { id } = action;
      const entry = this.sessions.get(id);

      if (!entry || entry.projectId !== projectId) throw unavailable();

      switch (action.kind) {
        case "resume": {
          const retry = this.retries.get(id);

          if (retry) {
            if (
              threadId !== entry.threadId ||
              JSON.stringify(await files(retry.launch)) !== JSON.stringify(retry.files)
            )
              throw new DesktopError({ reason: "files" });
            await this.start(id, retry.launch, retry.files, retry.create);
          } else await this.start(id, { kind: "empty" }, [], false);

          return { id };
        }

        case "cancel":
          if (!this.starting.has(id)) return { id };
          await this.stop(id);
          break;
        case "stop":
          await this.stop(id);
          break;
        case "discard":
          await this.discard(id);

          return {};
        case "keep":
          await this.save({ ...entry, kept: true, expiresAt: null });
          this.update(id, { kept: true, expiresAt: null });

          return { id };
        case "extend":
          if (entry.expiresAt !== null) {
            const expiresAt = this.deadline(entry);
            await this.save({ ...entry, expiresAt });

            if (this.sessions.get(id)?.expiresAt === entry.expiresAt)
              this.update(id, { expiresAt });
          }

          return { id };
        case "restart": {
          const live = this.running.get(id);

          if (
            !live ||
            entry.status !== "running" ||
            action.launch.kind === "empty" ||
            entry.machine
          )
            throw unavailable();
          this.update(id, { log: "" });
          await withDesktopFiles(this.directory, selected, (copies) =>
            live.guest.launch(action.launch, copies),
          );
          this.update(id, { build: title(action.launch, action.manifest) });
          break;
        }

        case "snapshot": {
          if (this.starting.has(id)) throw busy();

          if (this.snapshots.size >= 100) throw new DesktopError({ reason: "limit" });
          const snapshotId = NodeCrypto.randomUUID();
          await this.runtime.clone(entry.diskId ?? id, snapshotId);
          this.snapshots.set(
            snapshotId,
            withMachine(
              {
                id: snapshotId,
                name: action.name,
                projectId,
                build: entry.build,
                width: entry.width,
                height: entry.height,
              },
              entry.machine,
            ),
          );

          try {
            await this.save();
          } catch (error) {
            this.snapshots.delete(snapshotId);
            await this.runtime.discard(snapshotId);
            throw error;
          }

          this.publish();

          return { id: snapshotId };
        }

        case "restore": {
          if (this.running.has(id) || this.starting.has(id)) throw busy();
          const snapshot = snapshotFor(action.snapshotId);

          // A Linux image and an installed machine boot differently, so neither replaces the other.
          if (!snapshot.machine !== !entry.machine) throw unavailable();
          const diskId = NodeCrypto.randomUUID();
          await this.runtime.clone(snapshot.id, diskId);

          const replacement: Entry = withMachine(
            {
              ...entry,
              diskId,
              build: snapshot.build,
              width: snapshot.width,
              height: snapshot.height,
              status: "stopped",
              log: "Disk restored.",
            },
            snapshot.machine,
          );

          try {
            await this.save(replacement);
          } catch (error) {
            await this.runtime.discard(diskId);
            throw error;
          }

          this.retries.delete(id);
          this.update(id, replacement);
          await this.runtime
            .discard(entry.diskId ?? id)
            .catch(() => this.log(id, "Unable to remove the previous disk."));

          return { id };
        }
      }

      await this.save();
      this.publish();

      return { id };
    });
  }

  async close() {
    this.closing = true;
    clearTimeout(this.publishTimer);
    this.installation?.abort.abort();
    await this.installation?.done;
    await this.serial;
    await Promise.all(
      [...new Set([...this.starting.keys(), ...this.running.keys()])].map((id) => this.stop(id)),
    );
    await this.serial;
  }
}
