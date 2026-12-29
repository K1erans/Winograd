import { assert, choice, host, test } from "@anomaly/tear/mbt";
import { DesktopViewers } from "./DesktopViewers.ts";

type Action = { op: "hide" | "show" | "take" | "press"; client: number };

function open() {
  const keys: string[] = [];

  const viewers = new DesktopViewers(
    {
      input(event) {
        if (event.type === "key") keys.push(event.code);
      },
      stream() {},
      changed() {},
    },
    () => 0,
  );

  const clients = ["KeyA", "KeyB"].map((code) => {
    const state = { owner: false, generation: 0, visible: false };

    const connection = viewers.join((message) => {
      if (!(message instanceof Uint8Array) && message.type === "control") {
        state.owner = message.owner === message.viewer;
        state.generation = message.generation;
      }
    }, false);

    return { code, state, connection };
  });

  return { clients, keys, viewers };
}

const desktop = host<ReturnType<typeof open>, Action, boolean, number>({
  open,
  act({ clients, keys }, { op, client }) {
    const { code, connection, state } = clients[client]!;

    if (op === "press") {
      const before = keys.length;
      connection.receive({ type: "key", code, down: true, generation: state.generation });

      return keys.length === before + Number(state.owner && state.visible);
    }

    if (op === "take") connection.receive({ type: "take" });
    else {
      state.visible = op === "show";
      connection.receive({ type: "visible", enabled: state.visible });
    }

    return true;
  },
  observe: ({ clients }) => clients.filter(({ state }) => state.owner).length,
  close: ({ viewers }) => viewers.close(),
});

export default test<Action, undefined, { desktop: typeof desktop }>({
  id: "desktop-control",
  hosts: { desktop },
  maxSteps: 10,
  concurrency: 2,
  choices: () =>
    [0, 1].flatMap((client) =>
      (["show", "hide", "take", "press"] as const).map((op) => choice<Action>({ op, client })),
    ),
  act(w, action) {
    w.hosts.desktop.send(action);
  },
  reply(_w, _sent, accepted) {
    assert(accepted === true, "visible-owner-input");
  },
  check(w) {
    assert(w.snapshots.desktop <= 1, "single-owner");
  },
});
