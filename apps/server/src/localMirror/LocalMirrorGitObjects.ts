// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Long-lived git batch processes per object store; plain timers bound each read and idle life.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as Scan from "./LocalMirrorWorkspaceScanner.ts";

export const GIT_MAX_BUF = 64 * 1024 * 1024;
const GIT_BATCH_BYTES = 32 * 1024 * 1024;
export const GIT_TIMEOUT_MS = 30_000;
const IDLE_MS = 120_000;

// Not an object id, so `diff-tree --stdin` echoes it back (and flushes) after each diff;
// `--always` makes every resolvable pair print its commit id first.
const DIFF_END = "--end--";
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const EMPTY = new Uint8Array(0);

export function spawnGit(cwd: string, args: readonly string[]) {
  const child = NodeChildProcess.spawn("git", ["--no-optional-locks", ...args], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const err: Buffer[] = [];
  child.stdin.on("error", () => undefined);
  child.stderr.on("data", (c: Buffer) => void (err.length < 16 && err.push(c)));

  return { child, errMsg: () => Buffer.concat(err).toString("utf8").trim() };
}

interface BatchIo {
  readonly peek: () => Promise<number>;
  readonly until: (sep: number, alt?: number) => Promise<string>;
  readonly bytes: (n: number) => Promise<Uint8Array>;
}

function spawnBatch(cwd: string, args: readonly string[], onDead: () => void) {
  const { child, errMsg } = spawnGit(cwd, args);
  let buf: Buffer = Buffer.alloc(0);
  let chunks: Buffer[] = [];
  let pending = 0;
  let dead: Error | null = null;
  let wake: (() => void) | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  let idle: NodeJS.Timeout | undefined;
  let queued = 0;

  const closed = new Promise<void>((r) => {
    child.once("close", () => r());
    child.once("error", () => r());
  });

  const notify = () => {
    const fn = wake;
    wake = null;
    fn?.();
  };

  const die = (e: Error) => {
    if (!dead) {
      dead = e;
      clearTimeout(idle);
      onDead();
    }

    notify();
  };

  const kill = () => {
    if (dead) return;
    die(new Error(`git ${args[0]} stopped`));
    child.kill("SIGTERM");
  };

  child.stdout.on("data", (c: Buffer) => {
    chunks.push(c);
    pending += c.byteLength;
    notify();
  });
  child.on("error", die);
  child.on("close", (code) => die(new Error(`git ${args[0]} exited ${String(code)}: ${errMsg()}`)));

  const waitMore = () => new Promise<void>((res, rej) => (dead ? rej(dead) : void (wake = res)));

  const fill = async (n: number) => {
    while (buf.byteLength + pending < n) await waitMore();

    if (chunks.length) buf = Buffer.concat([buf, ...chunks]);
    [chunks, pending] = [[], 0];
  };

  const io: BatchIo = {
    peek: async () => (await fill(1), buf[0]!),
    until: async (sep, alt = sep) => {
      for (let from = 0; ;) {
        const [a, b] = [buf.indexOf(sep, from), buf.indexOf(alt, from)];
        const i = a < 0 ? b : b < 0 ? a : Math.min(a, b);

        if (i !== -1) {
          const s = buf.toString("utf8", 0, i);
          buf = buf.subarray(i + 1);

          return s;
        }

        from = buf.byteLength;
        await fill(from + 1);
      }
    },
    bytes: async (n) => {
      await fill(n);
      const out = new Uint8Array(buf.subarray(0, n));
      buf = buf.subarray(n);

      return out;
    },
  };

  const run = <A>(input: string, read: (io: BatchIo) => Promise<A>) => {
    const go = async () => {
      clearTimeout(idle);
      const timer = setTimeout(kill, GIT_TIMEOUT_MS);

      try {
        child.stdin.write(input);

        return await read(io);
      } catch (e) {
        kill();
        throw e;
      } finally {
        clearTimeout(timer);

        if (!dead) idle = setTimeout(kill, IDLE_MS).unref();
      }
    };

    // An idle process gets the request now, not after whatever else this tick schedules.
    const p = (queued++ ? tail.then(go) : go()).finally(() => void queued--);
    tail = p.catch(() => undefined);

    return p;
  };

  return { pid: child.pid, run, close: () => (kill(), closed) };
}

export type RawDiffEntry = readonly [
  oldMode: string,
  newMode: string,
  oldOid: string,
  newOid: string,
  status: string,
  relativePath: string,
];

// Objects are immutable by oid, so one pair of batch processes per object store serves every request in order.
function openStore(cwd: string, onDead: () => void) {
  let alive = true;

  const die = () => {
    if (!alive) return;
    alive = false;
    onDead();
    void cat.close();
    void diff.close();
  };

  const cat = spawnBatch(cwd, ["cat-file", "--batch-command", "--buffer"], die);

  const diff = spawnBatch(
    cwd,
    "diff-tree --stdin --always -r --raw -z --no-renames --no-abbrev".split(" "),
    die,
  );

  const get = (cmd: "info" | "contents", specs: readonly string[]) =>
    cat.run(`${specs.map((s) => `${cmd} ${s}`).join("\n")}\nflush\n`, async (io) => {
      const out: Array<{
        readonly oid: string;
        readonly type: string;
        readonly size: number;
        readonly bytes: Uint8Array;
      } | null> = [];

      for (const _ of specs) {
        const hdr = await io.until(10);
        const [oid = "", type = "", rawSize] = hdr.split(" ");

        if (type === "missing" || type === "ambiguous") {
          out.push(null);
          continue;
        }

        const size = Number(rawSize);

        if (!Number.isSafeInteger(size) || size < 0 || (cmd === "contents" && size > GIT_MAX_BUF))
          throw new Error(`Malformed cat-file '${hdr}'`);
        out.push({ oid, type, size, bytes: cmd === "contents" ? await io.bytes(size + 1) : EMPTY });
      }

      return out;
    });

  /** `git diff-tree -r --raw --no-renames base target`, without spawning git. */
  const diffCommits = async (base: string, target: string) => {
    const [b, t] =
      FULL_OID.test(base) && FULL_OID.test(target)
        ? [base, target]
        : (await get("info", [base, target])).map((o) => o?.oid);

    if (!b || !t) throw new Error(`Unknown commit '${b ? target : base}'`);

    const res = await diff.run(`${t} ${b}\n${DIFF_END}\n`, async (io) => {
      const out: RawDiffEntry[] = [];

      for (let found = false; ;) {
        if ((await io.peek()) === 0x3a) {
          const [oldMode = "", newMode = "", oldOid = "", newOid = "", st = ""] = (
            await io.until(0)
          )
            .slice(1)
            .split(" ");

          out.push([oldMode, newMode, oldOid, newOid, st, await io.until(0)]);
        } else if ((await io.until(0, 10)) !== DIFF_END) found = true;
        else return found ? out : null;
      }
    });

    if (!res) throw new Error(`Unknown commit '${base}' or '${target}'`);

    return res;
  };

  // Load pack indexes now so the first real request does not pay for it.
  void get("info", ["HEAD"])
    .then(([h]) => h && diffCommits(h.oid, h.oid))
    .catch(() => undefined);

  return {
    pids: [cat.pid, diff.pid],
    get,
    diffCommits,
    close: () => Promise.all([cat.close(), diff.close()]),
  };
}

export type GitObjectStore = ReturnType<typeof openStore>;

async function gitCommonDir(path: Path.Path, root: string) {
  for (let dir = root; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    const st = await NodeFSP.stat(dotGit).catch(() => null);

    if (st?.isDirectory()) return dotGit;

    if (st?.isFile()) {
      const raw = await NodeFSP.readFile(dotGit, "utf8").catch(() => "");
      const gitDir = /^gitdir: (.+)$/m.exec(raw)?.[1]?.trim();

      if (!gitDir) return null;
      const abs = path.resolve(dir, gitDir);
      const common = await NodeFSP.readFile(path.join(abs, "commondir"), "utf8").catch(() => "");

      return common.trim() ? path.resolve(abs, common.trim()) : abs;
    }

    if (path.dirname(dir) === dir) return null;
  }
}

export class LocalMirrorGitObjects extends Context.Service<
  LocalMirrorGitObjects,
  { readonly store: (realWorkspaceRoot: string) => Effect.Effect<GitObjectStore> }
>()("wino/localMirror/LocalMirrorGitObjects") {}

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const stores = new Map<string, GitObjectStore>();

  yield* Effect.addFinalizer(() =>
    Effect.forEach([...stores.values()], (r) => Effect.promise(() => r.close()), {
      concurrency: "unbounded",
      discard: true,
    }),
  );

  const open = (dir: string) => {
    const s: GitObjectStore = openStore(
      dir,
      () => void (stores.get(dir) === s && stores.delete(dir)),
    );

    stores.set(dir, s);

    return s;
  };

  const store = (realWorkspaceRoot: string) =>
    Effect.promise(async () => {
      const dir = (await gitCommonDir(path, realWorkspaceRoot)) ?? realWorkspaceRoot;

      return stores.get(dir) ?? open(dir);
    });

  return LocalMirrorGitObjects.of({ store });
});

export const layer = Layer.effect(LocalMirrorGitObjects, make);

export async function fetchBoundedBlobs(
  store: GitObjectStore,
  specs: readonly string[],
  maxBytes: number,
) {
  const blobs = new Map<string, Uint8Array>();
  const oversized = new Map<string, number>();
  const uniq = [...new Set(specs)];
  const infos = uniq.length ? await store.get("info", uniq) : [];

  // Probe sizes first with `info` so oversized blobs never enter RAM (M8).
  const eligible = uniq.flatMap((spec, i) => {
    const size = infos[i]?.size;

    if (size === undefined) return [];

    if (size > maxBytes) oversized.set(spec, size);

    return size > maxBytes ? [] : [{ spec, size }];
  });

  for (const batch of Scan.batchByBytes(eligible, GIT_BATCH_BYTES, (x) => x.size)) {
    const objs = await store.get(
      "contents",
      batch.map((x) => x.spec),
    );

    batch.forEach(
      ({ spec }, i) => void (objs[i] && blobs.set(spec, objs[i].bytes.subarray(0, -1))),
    );
  }

  return { blobs, oversized };
}
