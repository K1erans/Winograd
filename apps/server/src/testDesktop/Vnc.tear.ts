// oxlint-disable effecttsgo/node-builtin-import -- Exercise the Python helper over a private socket pair.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import { assert, choice, host, test } from "@anomaly/tear/mbt";
import { vncStream } from "./native/vnc.ts";
import { rfb } from "./runtime/rfb.ts";

type Action = { op: "resume" | "full" | "partial" };

const script = String.raw`
import socket, struct, sys, threading, time
vnc,peer=socket.socketpair()
width,height=2,2
frame=bytearray(16)
${rfb}
${vncStream}
capture=Capture()
peer.recv(10)
peer.sendall(struct.pack(">BBHHHHHi",0,0,1,0,0,width,height,0)+bytes(16))
assert next_update()
for command in sys.stdin:
    op=command.strip()
    if op=='resume':
        capture.stop()
        capture=Capture()
        peer.recv(10)
        print('hidden')
    else:
        rows=2 if op=='full' else 1
        peer.sendall(struct.pack('>BBH',0,0,rows))
        for row in range(rows):
            peer.sendall(struct.pack('>HHHHi',0,row,width,1,0)+bytes(width*4))
        print('present' if next_update() else 'hidden')
`;

function open() {
  const child = NodeChildProcess.spawn("python3", ["-I", "-u", "-c", script], {
    stdio: ["pipe", "pipe", "inherit"],
  });

  const output = NodeReadline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();

  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error("VNC test helper failed")),
    );
  });

  return { child, output, exit };
}

const screen = host<ReturnType<typeof open>, Action, boolean, null>({
  open,
  async act({ child, output }, action) {
    child.stdin.write(action.op + "\n");
    const line = await output.next();

    if (line.done) throw new Error("VNC test helper closed");

    return line.value === "present";
  },
  observe: () => null,
  close({ child, exit }) {
    child.stdin.end();

    return exit;
  },
});

export default test<Action, { fresh: boolean }, { screen: typeof screen }>({
  id: "vnc-refresh",
  maxSteps: 10,
  concurrency: 2,
  hosts: { screen },
  state: () => ({ fresh: true }),
  choices: () => (["resume", "full", "partial"] as const).map((op) => choice<Action>({ op })),
  act(w, action) {
    w.hosts.screen.send(action);
  },
  reply(w, sent, present) {
    if (sent.action.op === "resume") w.state.fresh = false;

    if (sent.action.op === "full") w.state.fresh = true;
    assert(present === w.state.fresh, "refresh-before-present");
  },
});
