// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Virtual and device desktops drive local processes, sockets and files at the Node boundary. Desktop stream and device timers run outside the Effect runtime.
// The bridge speaks an ordered binary protocol on a Node child stream.
import type { DesktopInput, DesktopLaunch } from "@t3tools/contracts/testDesktop";
import * as Schema from "effect/Schema";
import * as NodeFSP from "node:fs/promises";
import type * as NodeStream from "node:stream";
import * as NodeUtil from "node:util";

const Reply = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({ type: Schema.Literal("done"), request: Schema.Int, ok: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("log"),
    text: Schema.String.check(Schema.isMaxLength(2048)),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    transfer: Schema.optionalKey(Schema.Int),
    message: Schema.String.check(Schema.isMaxLength(300)),
  }),
  Schema.Struct({
    type: Schema.Literal("clipboard"),
    transfer: Schema.Int,
    text: Schema.String.check(Schema.isMaxLength(262144)),
  }),
  Schema.Struct({
    type: Schema.Literal("file"),
    transfer: Schema.Int,
    name: Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[^/\\\x00-\x1f]{1,255}$/)),
    data: Schema.String.check(
      Schema.isMaxLength(5592408),
      Schema.isPattern(/^[A-Za-z0-9+/]*={0,2}$/),
    ),
  }),
]);

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Reply));

type GuestCommand =
  | DesktopInput
  | { type: "sync" | "begin" | "stop" }
  | { type: "stream"; visible: boolean; audio: boolean }
  | { type: "file"; path: string; append: boolean; executable: boolean; data: string }
  | { type: "launch"; action: DesktopLaunch };

export type GuestOutput =
  | Uint8Array
  | Exclude<typeof Reply.Type, { type: "ready" | "done" | "log" }>;

// Helper tags are their own namespace: 0 text notes, 1 JPEG frames, 2 PCM audio.
// A host helper names its live capture path (ASCII) when it changes.
export const capturePathTag = 3;

// The guest sends a tag followed by a big-endian byte count and that many bytes.
// Preserve the tag for viewers, even when a read spans several packet boundaries.
export function desktopFrames(deliver: (frame: Buffer) => void) {
  const header = Buffer.alloc(5);
  let buffer = header;
  let used = 0;

  return (chunk: Buffer) => {
    let offset = 0;

    while (offset < chunk.length) {
      const count = chunk.copy(buffer, used, offset);
      offset += count;
      used += count;

      if (used !== buffer.length) continue;

      if (buffer === header) {
        const length = header.readUInt32BE(1);
        const tag = header.readUInt8(0);

        // An empty capture-path note is only a useless note.
        if (tag === capturePathTag && !length) {
          used = 0;
          continue;
        }

        if (tag > capturePathTag || !length || length > 8 * 1024 * 1024)
          throw new Error("Invalid desktop packet");
        buffer = Buffer.allocUnsafe(length + 1);
        buffer[0] = tag;
        used = 1;
      } else {
        deliver(buffer);
        buffer = header;
        used = 0;
      }
    }
  };
}

export function createBridge(
  stdin: NodeStream.Writable,
  emit: (out: GuestOutput) => void,
  log: (line: string) => void,
) {
  const ready = Promise.withResolvers<void>();
  let seq = 0;
  const pending = new Map<number, (ok: boolean) => void>();

  const receive = desktopFrames((frame) => {
    if (frame[0] !== 0) {
      emit(frame);

      return;
    }

    const message = decode(frame.toString("utf8", 1));

    switch (message.type) {
      case "ready":
        ready.resolve();
        break;
      case "done":
        pending.get(message.request)?.(message.ok);
        break;
      case "log":
        log(NodeUtil.stripVTControlCharacters(message.text));
        break;
      default:
        emit(message);
    }
  });

  let released = false;

  function write(event: GuestCommand & { request?: number }) {
    if (!stdin.writable) return false;

    // Keep room for one reset after the last accepted input even if a large
    // upload exhausted the normal budget. Repeated resets are idempotent.
    if (event.type === "releaseKeys") {
      if (released) return true;
      released = true;
    } else {
      if (stdin.writableLength > 8 * 1024 * 1024) return false;
      released = false;
    }

    stdin.write(JSON.stringify(event) + "\n");

    return true;
  }

  function request(event: GuestCommand) {
    const id = ++seq;

    return new Promise<void>((resolve, reject) => {
      const complete = (ok: boolean) => {
        clearTimeout(timer);
        pending.delete(id);

        if (ok) resolve();
        else reject(new Error("The desktop did not complete the request."));
      };

      const timer = setTimeout(() => complete(false), 30000);
      pending.set(id, complete);

      if (!write({ ...event, request: id })) complete(false);
    });
  }

  async function launch(action: DesktopLaunch, files: readonly { source: string; path: string }[]) {
    if (action.kind === "empty") return;
    await request({ type: "begin" });

    for (const file of files) {
      const source = await NodeFSP.open(file.source, "r");

      try {
        const stat = await source.stat();

        const executable =
          Boolean(stat.mode & 0o111) || (action.kind === "build" && action.path === file.path);

        let append = false;
        const chunk = Buffer.allocUnsafe(Math.min(stat.size, 256 * 1024));

        do {
          const { bytesRead } = await source.read(chunk);

          if (!bytesRead && append) break;
          await request({
            type: "file",
            path: file.path,
            append,
            executable,
            data: chunk.toString("base64", 0, bytesRead),
          });
          append = true;
        } while (chunk.length);
      } finally {
        await source.close();
      }
    }

    await request({ type: "launch", action });
  }

  function close() {
    ready.reject(new Error("The desktop stopped before the screen was ready."));

    for (const finish of pending.values()) finish(false);
  }

  return { ready: ready.promise, receive, close, write, request, launch };
}
