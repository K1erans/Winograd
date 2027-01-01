import type {
  DesktopAction,
  DesktopCommandResult,
  DesktopLaunch,
  DesktopSession,
  DeviceDesktopStatus,
} from "@t3tools/contracts/testDesktop";
import type {
  DesktopReply,
  DesktopUpdate,
  MobileDesktopMessage,
} from "@t3tools/client-runtime/test-desktop/mobile";
import { button, el, field, showViewer } from "./desktop-controls.browser";

const styles = `
:root{color-scheme:light dark;font:15px system-ui,sans-serif;--line:color-mix(in srgb,CanvasText 18%,Canvas)}
*{box-sizing:border-box}
body{height:100dvh;margin:0;display:flex;flex-direction:column;background:Canvas;color:CanvasText;overflow:hidden}
[hidden]{display:none!important}
header,nav{display:flex;align-items:center;gap:7px;padding:5px 8px;overflow-x:auto;flex-shrink:0;white-space:nowrap}
header{border-bottom:1px solid var(--line)}
strong{overflow:hidden;text-overflow:ellipsis;flex:1}
button,input,select,textarea{background:Canvas;color:CanvasText;border:1px solid var(--line);border-radius:10px;font:inherit;padding:10px;min-height:42px;margin:2px;max-width:100%}
input,select,textarea{display:block;width:100%;margin:6px 0 10px;font-size:16px}
button{font-weight:550}
button:active,button[aria-pressed=true],.primary{background:CanvasText;color:Canvas}
button:disabled{opacity:.45}
.danger,output{color:light-dark(#b51d18,#ff918c)}
p,small,pre{opacity:.78;margin:6px 0;overflow-wrap:anywhere}
h3{margin:2px 0 6px}
pre{white-space:pre-wrap;max-height:28dvh;overflow:auto}
output{padding:6px;max-height:20dvh;overflow:auto;overflow-wrap:anywhere}
summary{padding:12px 0}
fieldset,aside{border:0;margin:0;padding:0 12px;overflow:auto;min-width:0}
section{max-width:720px;padding:14px 0;margin:auto;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
main{display:flex;flex-direction:column;flex:1;min-height:0}
article{flex:1;min-height:0;overflow:auto;background:#141414;display:grid;justify-items:safe center;align-items:safe center;grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
canvas{max-width:100%;max-height:100%;touch-action:none;outline:0;user-select:none;-webkit-touch-callout:none}
canvas.actual{max-height:none;max-width:none}
aside{flex-shrink:0;max-height:50%;border-top:1px solid var(--line)}
aside nav{padding:0}
main>section,dialog{position:absolute;inset:0;margin:auto;background:Canvas;max-width:94vw;max-height:90%;width:fit-content;height:fit-content;padding:12px;border:1px solid var(--line);border-radius:12px;overflow:auto;box-shadow:0 4px 32px #0006}
main>section canvas,video,img{display:block;max-width:100%;max-height:65dvh}
dialog::backdrop{background:#0006}
`;

function post(message: MobileDesktopMessage) {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- The native WebView bridge accepts one string.
  window.ReactNativeWebView.postMessage(JSON.stringify(message));
}

let seq = 0;
const access = new Map<number, (url: string | null) => void>();
let command: { seq: number; onSuccess: (result: DesktopCommandResult) => void } | null = null;
let app: ReturnType<typeof desktop> | undefined;

export function start() {
  document.head.append(el("style", styles));

  const fit = () => {
    document.body.style.height = (window.visualViewport?.height ?? window.innerHeight) + "px";
  };

  window.visualViewport?.addEventListener("resize", fit);
  fit();
  post({ type: "ready" });
}

export function receive(reply: DesktopReply) {
  switch (reply.type) {
    case "picked":
      app?.picked(reply);
      break;
    case "error":
      app?.fail(reply.message);
      break;
    case "update":
      app ??= desktop(reply);
      app.update(reply);
      break;
    case "access":
      access.get(reply.seq)?.(reply.url);
      access.delete(reply.seq);
      break;
    case "result":
      if (command?.seq === reply.seq) {
        const done = command.onSuccess;
        command = null;
        app?.settle(reply.error);

        if (reply.result) done(reply.result);
      }

      break;
  }
}

function launchId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;

  return Array.from(
    bytes,
    (byte, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + byte.toString(16).padStart(2, "0"),
  ).join("");
}

function desktop(initial: DesktopUpdate) {
  const l = initial.labels;
  let model = initial;
  let viewer: ReturnType<typeof showViewer> | undefined;
  let deviceMode = false;
  let selected = "";
  let pending = "";
  const manage = el("fieldset");

  const close = button(l.close, () => {
    command = null;
    disconnect();
    post({ type: "close" });
  });

  const title = el("strong");
  const header = el("header");
  const error = el("output");
  error.hidden = true;

  function fail(message: string | null) {
    error.hidden = !message;

    if (message)
      error.replaceChildren(
        document.createTextNode(message),
        button(l.dismiss, () => fail(null)),
      );
  }

  const back = button(l.manage, () => {
    if (deviceMode) {
      endDevice();

      return;
    }

    viewer?.active(false);

    if (viewer) viewer.root.hidden = true;
    back.hidden = true;
    manage.hidden = false;
    title.textContent = l.title;
  });

  back.hidden = true;
  header.append(close, title, back);
  document.body.append(header, error, manage);

  function disconnect() {
    selected = "";
    close.hidden = false;
    title.style.whiteSpace = "";
    viewer?.dispose();
    viewer = undefined;

    for (const resolve of access.values()) resolve(null);
    access.clear();
    manage.hidden = false;
    back.hidden = true;
    title.textContent = l.title;
  }

  function open(session: Pick<DesktopSession, "id" | "name">) {
    pending = "";
    const { id } = session;

    if (selected !== id) {
      disconnect();
      selected = id;
      viewer = showViewer(
        l,
        () =>
          new Promise((resolve) => {
            const next = ++seq;
            access.set(next, resolve);
            post({ type: "access", id, seq: next });
          }),
        (name, data) => post({ type: "share", id, name, data }),
        model.canAttach ? (data, mimeType) => post({ type: "attach", id, mimeType, data }) : null,
        model.nativePicker ? () => post({ type: "pick", id }) : null,
        (locked) => {
          close.disabled = back.disabled = locked;
        },
        fail,
        deviceMode ? endDevice : undefined,
      );
      document.body.append(viewer.root);
    }

    if (!viewer) return;
    close.hidden = deviceMode;
    title.style.whiteSpace = deviceMode ? "normal" : "";
    back.textContent = deviceMode ? l.disconnect : l.manage;
    title.textContent = session.name;
    manage.hidden = true;
    back.hidden = false;
    viewer.root.hidden = false;
    viewer.active(model.active);
  }

  function waitFor(id: string) {
    pending = id;
    const target = model.state?.sessions.find((s) => s.id === pending);

    if (target?.status === "running") open(target);
    else if (target && target.status !== "starting") pending = "";
  }

  function send(
    action: DesktopAction,
    onSuccess: (result: DesktopCommandResult) => void = () => {},
  ) {
    if (command) return;
    fail(null);
    manage.disabled = true;
    command = { seq: ++seq, onSuccess };
    post({ type: "command", seq, action });
  }

  function confirmAction(label: string, text: string, action: DesktopAction) {
    const dialog = el("dialog");
    dialog.append(
      el("p", text),
      button(l.cancel, () => dialog.close()),
      button(
        label,
        () => {
          dialog.close();
          send(
            action,
            action.kind === "deviceRevoke" ? (result) => showDevice(result.device) : undefined,
          );
        },
        "danger",
      ),
    );
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }

  const form = el("section");
  const name = field(l.name, l.title);
  name.maxLength = 128;
  const hours = field(l.idle, "24");
  hours.type = "number";
  hours.min = "1";
  hours.max = "8760";
  const kind = el("select");

  for (const value of ["empty", "command", "build"] as const) kind.add(new Option(l[value], value));
  kind.setAttribute("aria-label", l.create);
  const target = field(l.commandHint);
  target.maxLength = 8192;
  const paths = el("textarea");
  paths.placeholder = l.paths;
  paths.rows = 3;
  const scripts = el("div");
  const snapshots = el("select");
  snapshots.setAttribute("aria-label", l.from);

  const remove = button(
    l.deleteSnapshot,
    () =>
      confirmAction(l.deleteSnapshot, l.deleteSnapshotConfirm, {
        kind: "deleteSnapshot",
        snapshotId: snapshots.value,
      }),
    "danger",
  );

  const files = el("pre");
  const snapshotLabel = el("label", l.from);
  let manifest: string | undefined;
  let approved: DesktopLaunch | null = null;
  let requestId = "";

  function launch(): DesktopLaunch {
    const list = paths.value
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    switch (kind.value) {
      case "command":
        return { kind: "command", command: target.value.trim(), paths: list };
      case "build":
        return { kind: "build", path: target.value.trim(), paths: list };
      default:
        return { kind: "empty" };
    }
  }

  const review = button(l.review, () => {
    if (!target.value.trim()) {
      fail(l.invalid);

      return;
    }

    const input = launch();
    send({ kind: "plan", launch: input }, (result) => {
      manifest = result.manifest;
      approved = input;
      files.textContent = l.copy + "\n" + (result.files ?? []).join("\n");
      create.disabled = false;
      restart.disabled = false;
    });
  });

  function selectedLaunch() {
    const value = approved ?? { kind: "empty" as const };

    return manifest ? { launch: value, manifest } : { launch: value };
  }

  const create = button(
    l.create,
    () => {
      if (!name.value.trim() || !hours.value || !hours.checkValidity()) {
        fail(l.invalid);

        return;
      }

      requestId ||= launchId();

      const action = {
        kind: "launch" as const,
        name: name.value.trim(),
        idleHours: Number(hours.value),
        ...selectedLaunch(),
        requestId,
      };

      send(snapshots.value ? { ...action, snapshotId: snapshots.value } : action, (result) => {
        requestId = "";

        if (result.id) waitFor(result.id);
      });
    },
    "primary",
  );

  const restart = button(l.restart, () =>
    confirmAction(l.restart, l.stopConfirm, {
      kind: "restart",
      id: selected,
      ...selectedLaunch(),
    }),
  );

  function reset() {
    requestId = "";
    const empty = kind.value === "empty";
    manifest = undefined;
    approved = null;
    files.textContent = "";
    review.hidden = target.hidden = paths.hidden = empty;
    scripts.hidden = kind.value !== "command";
    target.placeholder = kind.value === "command" ? l.commandHint : l.executable;
    create.disabled = !empty;
    restart.disabled = true;
    restart.hidden = !selected || empty;
    review.disabled = !target.value.trim();

    create.textContent = snapshots.value ? l.copySnapshot : l.create;
    remove.hidden = !snapshots.value;
  }

  form.oninput = reset;
  kind.onchange = reset;
  snapshots.onchange = reset;

  form.append(
    el("h3", l.create),
    name,
    el("label", l.idle),
    hours,
    snapshotLabel,
    snapshots,
    remove,
    kind,
    scripts,
    target,
    paths,
    files,
    review,
    create,
    restart,
  );
  reset();
  const cards = new Map<string, HTMLElement>();

  function card(session: DesktopSession) {
    const { id, status } = session;
    const node = el("section");
    node.append(
      el("h3", session.name + " · " + l[status]),
      el("p", session.build + " · " + session.width + " × " + session.height),
      el(
        "p",
        session.kept
          ? l.kept
          : session.expiresAt
            ? l.expires + " " + new Date(session.expiresAt).toLocaleString()
            : l.idle + " · " + session.idleHours,
      ),
    );

    if (session.recording) node.append(el("p", l.recording));

    if (status === "running") node.append(button(l.open, () => open(session), "primary"));
    else if (status === "starting")
      node.append(button(l.cancel, () => send({ kind: "cancel", id })));
    else
      node.append(
        button(
          status === "stopped" ? l.resume : l.retry,
          () => send({ kind: "resume", id }, () => waitFor(id)),
          "primary",
        ),
      );

    if (!session.kept) node.append(button(l.keep, () => send({ kind: "keep", id })));

    if (session.expiresAt) node.append(button(l.extend, () => send({ kind: "extend", id })));

    if (status === "running")
      node.append(
        button(l.stop, () =>
          confirmAction(l.stop, session.name + " · " + l.stopConfirm, { kind: "stop", id }),
        ),
      );

    if (status !== "starting") {
      node.append(
        button(
          l.discard,
          () =>
            confirmAction(l.discard, session.name + " · " + l.deleteConfirm, {
              kind: "discard",
              id,
            }),
          "danger",
        ),
      );
      const details = el("details");
      const snapshot = field(l.snapshotName);
      snapshot.maxLength = 128;
      details.append(
        el("summary", l.snapshots),
        el("p", l.snapshotWarning),
        snapshot,
        button(l.save, () => {
          if (snapshot.value.trim())
            send({ kind: "snapshot", id, name: snapshot.value.trim() }, () => {
              snapshot.value = "";
            });
        }),
      );

      if (status === "stopped" || status === "failed")
        for (const s of model.state?.snapshots ?? []) {
          details.append(
            button(l.restore + " · " + s.name, () =>
              confirmAction(l.restore, session.name + " · " + s.name + " · " + l.replaceConfirm, {
                kind: "restore",
                id,
                snapshotId: s.id,
              }),
            ),
          );
        }

      node.append(details);
    }

    if (session.log) {
      const logs = el("details");
      logs.open =
        status === "failed" || status === "starting" || session.log.includes("Launch failed.");
      logs.append(el("summary", l.logs), el("pre", session.log));
      node.append(logs);
    }

    return node;
  }

  const heading = el("section");
  const host = el("section");
  const sessions = el("div");

  const uninstall = button(l.uninstall, () =>
    confirmAction(l.uninstall, l.removeConfirm, { kind: "removeSetup" }),
  );

  const modes = el("nav");
  const virtual = button(l.virtual, () => choose(false));
  const device = button(l.device, () => choose(true));
  modes.append(virtual, device);
  const guest = el("div");
  guest.append(host, sessions, form, uninstall);
  const screen = el("section");
  manage.append(heading, modes, guest, screen);

  function endDevice() {
    disconnect();
    showDevice(undefined, l.ended);
  }

  function showDevice(status?: DeviceDesktopStatus, message?: string) {
    screen.replaceChildren(
      el("h3", [model.title, status?.display].filter(Boolean).join(" · ")),
      el("p", l.warning),
    );

    if (!model.deviceSupported) {
      screen.append(el("p", l.unsupported));

      return;
    }

    if (message) screen.append(el("p", message));

    if (status) {
      if (status.remote !== "pending") screen.append(el("p", l.status[status.status]));

      if (status.detail) screen.append(el("p", status.detail));

      if (status.remote === "pending") screen.append(el("p", l.pendingAccess));

      if (status.remote === "available")
        screen.append(
          button(l.requestAccess, () =>
            send({ kind: "deviceRequest" }, (result) => showDevice(result.device)),
          ),
        );

      if (status.code) screen.append(el("p", l.code + " · " + status.code));

      if (status.status === "ready" && status.display)
        screen.append(
          button(
            l.connect,
            () => {
              send({ kind: "deviceConnect", display: status.display }, (result) => {
                if (model.active && !document.hidden && result.id?.startsWith("device-")) {
                  open({
                    id: result.id,
                    name: [l.device, model.title, status.display].join(" · "),
                  });
                } else showDevice(result.device);
              });
            },
            "primary",
          ),
        );

      if (
        (status.remote !== "pending" &&
          ["disabled", "approval", "ready"].includes(status.status)) ||
        (status.status === "unavailable" && (status.display || status.revokeOnly))
      )
        screen.append(
          button(
            l.permissions,
            () => {
              send({ kind: "deviceAccess" }, (result) => showDevice(result.device));
            },
            status.status === "ready" ? "" : "primary",
          ),
        );

      if (status.requests) {
        screen.append(el("h3", l.reviewAccess + " (" + status.requests.length + ")"));

        for (const item of status.requests) {
          const code = field(l.code);
          code.maxLength = 16;

          const approve = button(
            l.approveAccess,
            () => {
              send({ kind: "deviceApprove", id: item.id, code: code.value }, (result) =>
                showDevice(result.device),
              );
              code.value = "";
            },
            "primary",
          );

          approve.disabled = true;
          code.oninput = () => {
            approve.disabled = !code.value.trim();
          };

          screen.append(
            el("strong", item.name),
            el("p", l.approvalWarning),
            code,
            approve,
            button(l.denyAccess, () =>
              send({ kind: "deviceDeny", id: item.id }, (result) => showDevice(result.device)),
            ),
          );
        }
      }

      if (status.clients?.length) {
        screen.append(el("h3", l.trustedClients));

        for (const client of status.clients) {
          const name = client.name + (client.current ? " · " + l.currentClient : "");
          screen.append(
            el("p", name),
            button(
              l.revokeClient,
              () =>
                confirmAction(l.revokeClient, name + " · " + l.revokeWarning, {
                  kind: "deviceRevoke",
                  id: client.id,
                }),
              "danger",
            ),
          );
        }
      }
    }

    screen.append(button(l.check, checkDevice));
  }

  function checkDevice() {
    send({ kind: "deviceStatus" }, (result) => showDevice(result.device));
  }

  function choose(useDevice: boolean) {
    if (useDevice === deviceMode) return;
    pending = "";
    disconnect();
    fail(null);
    deviceMode = useDevice;
    virtual.setAttribute("aria-pressed", String(!useDevice));
    device.setAttribute("aria-pressed", String(useDevice));
    guest.hidden = useDevice;
    screen.hidden = !useDevice;

    if (useDevice) {
      showDevice();

      if (model.deviceSupported) checkDevice();
    }
  }

  virtual.setAttribute("aria-pressed", "true");
  device.setAttribute("aria-pressed", "false");
  screen.hidden = true;
  let lastSnapshots = "";

  return {
    fail,
    picked(file: Extract<DesktopReply, { type: "picked" }>) {
      if (selected === file.id) viewer?.picked(file.name, file.data);
    },
    settle(message: string | null) {
      manage.disabled = false;
      fail(message);
    },
    update(next: DesktopUpdate) {
      const changed = model.deviceSupported !== next.deviceSupported;
      model = next;

      if (deviceMode && (!next.active || changed)) {
        command = null;
        manage.disabled = false;

        if (selected) endDevice();
        else showDevice();
      }

      scripts.replaceChildren(
        ...next.scripts.map((script) =>
          button(script.name, () => {
            target.value = script.command;
            reset();
          }),
        ),
      );
      const state = next.state;

      if (!state) {
        if (!deviceMode) disconnect();
        heading.replaceChildren(el("p", next.error ?? l.loading));

        if (next.error) heading.append(button(l.retry, () => post({ type: "retry" })));
        sessions.hidden = host.hidden = form.hidden = uninstall.hidden = true;

        return;
      }

      if (!selected) title.textContent = l.title;
      heading.replaceChildren(el("h3", next.title + " · Linux"), el("p", next.workspace));

      if (
        !deviceMode &&
        selected &&
        !state.sessions.some((s) => s.id === selected && s.status === "running")
      )
        disconnect();

      if (!deviceMode && pending) waitFor(pending);
      viewer?.active(next.active && !!manage.hidden);
      const { status, source, location, download, log } = state.host;
      host.hidden = status === "ready";
      sessions.hidden = false;
      form.hidden = uninstall.hidden = !host.hidden;
      restart.hidden = !selected || kind.value === "empty";

      if (!host.hidden) {
        host.replaceChildren(
          el("h3", l.start),
          el("p", l.requirements),
          el("p", [source, location, download].join(" · ")),
          el("pre", log),
        );

        if (status === "installing")
          host.append(button(l.cancel, () => send({ kind: "cancelSetup" })));
        else if (status !== "unavailable")
          host.append(
            button(
              status === "failed" ? l.retry : l.setup,
              () => send({ kind: "setup" }),
              "primary",
            ),
          );
      }

      const snapshotKey = JSON.stringify(state.snapshots);

      if (snapshotKey !== lastSnapshots) {
        lastSnapshots = snapshotKey;
        const from = snapshots.value;
        snapshots.replaceChildren(new Option(l.clean, ""));

        for (const s of state.snapshots) snapshots.add(new Option(s.name + " · " + s.build, s.id));

        if (state.snapshots.some((s) => s.id === from)) snapshots.value = from;
        else if (from) reset();
        snapshots.hidden = snapshotLabel.hidden = !state.snapshots.length;
      }

      const stale = new Map(cards);
      cards.clear();

      for (const session of state.sessions) {
        const key = JSON.stringify(session) + snapshotKey;
        const node = stale.get(key) ?? card(session);
        cards.set(key, node);
        stale.delete(key);

        if (!node.parentElement) sessions.append(node);
      }

      for (const node of stale.values()) node.remove();
    },
  };
}
