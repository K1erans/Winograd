import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DesktopAction,
  type DesktopCommandResult,
  type DesktopSession,
  type DesktopState,
} from "@t3tools/contracts/testDesktop";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Atom from "effect/reactivity/Atom";
import type * as HttpClient from "effect/http/HttpClient";
import { msg, type M } from "gt-i18n";
import type { PreparedConnection } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createDesktopEnvironmentAtoms } from "../state/desktop.ts";
import { resolveDeviceHubAccess, withDeviceHubQuery } from "../state/deviceHubAccess.ts";
import { runAtomCommand } from "../state/runtime.ts";

const Share = Schema.Struct({
  type: Schema.Literal("share"),
  id: Schema.String,
  name: Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[^/\\\x00-\x1f]{1,255}$/)),
  data: Schema.String.check(Schema.isMaxLength(5592408)),
});

const Message = Schema.Union([
  Share,
  Schema.Struct({ type: Schema.Literal("pick"), id: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("attach"),
    id: Schema.String,
    mimeType: Schema.Literals(["image/png", "video/webm", "video/mp4"]),
    data: Schema.String.check(Schema.isMaxLength(5592408)),
  }),
  Schema.Struct({ type: Schema.Literals(["ready", "close", "retry"]) }),
  Schema.Struct({ type: Schema.Literal("command"), seq: Schema.Int, action: DesktopAction }),
  Schema.Struct({ type: Schema.Literal("access"), seq: Schema.Int, id: Schema.String }),
]);

const decodeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literals(["command", "access"]),
      seq: Schema.Int,
    }),
  ),
);

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message));

export type MobileDesktopMessage = typeof Message.Type;

export function mobileDesktopMessage(
  data: string,
  sessions: readonly Pick<DesktopSession, "id" | "status">[],
  deviceSupported = false,
) {
  const request = Option.getOrNull(decodeMessage(data));

  if (request?.type === "access" && deviceSupported && /^device-[a-f0-9-]{36}$/.test(request.id))
    return request;

  if (request?.type === "command" && request.action.kind.startsWith("device") && !deviceSupported)
    return null;

  if (
    (request?.type === "pick" ||
      request?.type === "access" ||
      request?.type === "share" ||
      request?.type === "attach") &&
    !sessions.some((session) => session.id === request.id && session.status === "running")
  )
    return null;

  return request;
}

export function mobileDesktopDocument(script: string) {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src ws: wss:; img-src blob: data:; media-src blob:; base-uri 'none'; form-action 'none'"></head><body><script>${script.replace(/<\/script/gi, "<\\/script")}\nT3DesktopStream.start()</script></body></html>`;
}

export function desktopHostLabel(label: string | undefined, id: EnvironmentId) {
  return label && label !== id ? label + " · " + id.slice(-8) : id;
}

export function deviceDesktopLabels(m: M) {
  return {
    virtual: m(msg("Virtual Desktop")),
    device: m(msg("Device Desktop")),
    warning: m(
      msg(
        "You’ll see and control the real screen on this host. Anyone at the device can see your actions.",
      ),
    ),
    unsupported: m(
      msg(
        "This host does not support Device Desktop. Use an updated Winograd server on Linux with a supported Wayland session.",
      ),
    ),
    status: {
      disabled: m(
        msg(
          "Device Desktop is off. Open permissions on the host to turn it on and trust this client.",
        ),
      ),
      approval: m(
        msg("Open permissions on the host and match the code before trusting this client."),
      ),
      ready: m(msg("This client is trusted. You can connect without another approval.")),
      denied: m(msg("Device Desktop requires a fully authorized, paired client.")),
      unavailable: m(msg("The host screen is unavailable.")),
      busy: m(
        msg(
          "Finish any open permission request on the host or end active sharing, then check again.",
        ),
      ),
    },
    requestAccess: m(msg("Request remote approval")),
    pendingAccess: m(
      msg("Enter this code on your approver device within five minutes. Never send it in chat."),
    ),
    reviewAccess: m(msg("Desktop access requests")),
    approvalWarning: m(
      msg("Enter the requesting device’s code to allow ongoing screen, keyboard and mouse access."),
    ),
    approveAccess: m(msg("Approve access")),
    denyAccess: m(msg("Deny")),
    trustedClients: m(msg("Trusted desktop clients")),
    currentClient: m(msg("This device")),
    revokeClient: m(msg("Revoke access")),
    revokeWarning: m(
      msg(
        "Revoking desktop access ends all active desktop streams. Reconnecting this device requires approval on the host.",
      ),
    ),
    cancelRevoke: m(msg("Cancel")),
    permissions: m(msg("Open permissions on host")),
    code: m(msg("Client code")),
    textLimit: m(msg("Enter up to 256 characters at a time.")),
    check: m(msg("Check again")),
    connect: m(msg("Connect")),
    disconnect: m(msg("Disconnect")),
    ended: m(msg("Device Desktop disconnected.")),
    connecting: m(msg("Connecting…")),
  };
}

export function desktopLabels(m: M) {
  return {
    ...deviceDesktopLabels(m),
    title: m(msg("Desktop")),
    close: m(msg("Return to thread")),
    manage: m(msg("Manage desktops")),
    loading: m(msg("Checking host…")),
    denied: m(msg("This connection cannot manage desktops.")),
    start: m(msg("Set up Linux desktops")),
    requirements: m(msg("Requires Linux, KVM and rootless Podman. Downloads stay on this host.")),
    setup: m(msg("Set up")),
    uninstall: m(msg("Remove desktop tools")),
    removeConfirm: m(
      msg("Remove desktop tools from this host? Saved disks and snapshots will stay."),
    ),
    cancel: m(msg("Cancel")),
    retry: m(msg("Retry")),
    create: m(msg("Run in new desktop")),
    clean: m(msg("Clean desktop")),
    name: m(msg("Desktop name")),
    idle: m(msg("Idle hours")),
    empty: m(msg("Empty")),
    command: m(msg("Run command")),
    build: m(msg("Existing build")),
    executable: m(msg("Executable path in this project")),
    commandHint: m(msg("Command inside the desktop")),
    paths: m(msg("Project paths to copy, one per line. Use . for the project.")),
    review: m(msg("Review files")),
    copy: m(msg("Files to copy")),
    from: m(msg("Start from")),
    copySnapshot: m(msg("Open a copy")),
    restart: m(msg("Restart app")),
    running: m(msg("Running")),
    starting: m(msg("Starting…")),
    stopped: m(msg("Stopped")),
    failed: m(msg("Failed")),
    open: m(msg("Open")),
    resume: m(msg("Resume")),
    kept: m(msg("Kept")),
    keep: m(msg("Keep desktop")),
    extend: m(msg("Extend")),
    recording: m(msg("Recording")),
    logs: m(msg("Logs")),
    discard: m(msg("Discard")),
    deleteConfirm: m(msg("Delete all files and unsaved work? Saved snapshots will stay.")),
    stop: m(msg("Stop")),
    stopConfirm: m(msg("Open applications and unsaved changes will be lost.")),
    snapshots: m(msg("Disk snapshots")),
    snapshotName: m(msg("Snapshot name")),
    save: m(msg("Save snapshot")),
    restore: m(msg("Restore")),
    replaceConfirm: m(msg("Replace all files with this snapshot? This cannot be undone.")),
    deleteSnapshot: m(msg("Delete snapshot")),
    deleteSnapshotConfirm: m(msg("Delete this snapshot? This cannot be undone.")),
    snapshotWarning: m(
      msg("Only files on disk are saved. Unsaved changes in memory are excluded."),
    ),
    control: m(msg("Take control")),
    release: m(msg("Release")),
    mute: m(msg("Mute")),
    unmute: m(msg("Unmute")),
    screen: m(msg("Desktop screen")),
    disconnected: m(msg("Disconnected · Reconnect")),
    watching: m(msg("Watching")),
    other: m(msg("Another viewer has control")),
    type: m(msg("Keyboard")),
    text: m(msg("Type international text")),
    paste: m(msg("Send clipboard")),
    read: m(msg("Read clipboard")),
    trackpad: m(msg("Trackpad")),
    direct: m(msg("Touch")),
    tools: m(msg("Desktop tools")),
    fit: m(msg("Fit")),
    actual: m(msg("Actual pixels")),
    screenshot: m(msg("Screenshot")),
    record: m(msg("Record")),
    stopRecording: m(msg("Stop recording")),
    recordError: m(msg("Screen recording is unavailable in this browser.")),
    upload: m(msg("Upload to desktop")),
    transfer: m(msg("Transfer one file at a time through Desktop/Transfers.")),
    fileSize: m(msg("Choose a file up to 4 MB.")),
    download: m(msg("Download")),
    filename: m(msg("File name in Transfers")),
    attach: m(msg("Attach to thread")),
    attachFailed: m(msg("Could not attach file")),
    dismiss: m(msg("Dismiss")),
    error: m(msg("Desktop viewer could not load. Reconnect to try again.")),
    invalid: m(msg("Check the desktop name, command, paths and idle hours.")),
    expires: m(msg("Expires")),
    resize: m(msg("Resize desktop")),
  };
}

export type DesktopUpdate = {
  readonly type: "update";
  readonly state: DesktopState | null;
  readonly error: string | null;
  readonly title: string;
  readonly workspace: string;
  readonly labels: ReturnType<typeof desktopLabels>;
  readonly scripts: readonly { readonly name: string; readonly command: string }[];
  readonly active: boolean;
  readonly deviceSupported: boolean;
  readonly canAttach: boolean;
  readonly nativePicker?: boolean;
};

export type DesktopReply =
  | DesktopUpdate
  | { readonly type: "picked"; readonly id: string; readonly name: string; readonly data: string }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "access"; readonly seq: number; readonly url: string | null }
  | {
      readonly type: "result";
      readonly seq: number;
      readonly result: DesktopCommandResult | null;
      readonly error: string | null;
    };

export function desktopReplyScript(reply: DesktopReply) {
  return `window.T3DesktopStream?.receive(${JSON.stringify(reply).replace(/</g, "\\u003c")});true;`;
}

export function createMobileDesktop<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  registry: AtomRegistry.AtomRegistry,
  preparedConnection: (id: EnvironmentId) => Atom.Atom<Option.Option<PreparedConnection>>,
) {
  const desktops = createDesktopEnvironmentAtoms(runtime);

  return {
    ...desktops,
    async handle(
      data: string,
      target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
      update: DesktopUpdate,
      send: (reply: DesktopReply) => void,
      close: () => void,
      retry: () => void,
      share: (bytes: Uint8Array, name: string) => Promise<boolean>,
      attach: (bytes: Uint8Array, name: string, mimeType: string) => Promise<boolean>,
      pick?: () => Promise<{ readonly name: string; readonly data: string } | null>,
    ) {
      const { environmentId, threadId } = target;

      const request = mobileDesktopMessage(
        data,
        update.state?.sessions ?? [],
        update.deviceSupported,
      );

      if (!request) {
        // An invalid form or a stale access request must release the pending WebView request.
        const invalid = Option.getOrNull(decodeRequest(data));

        if (invalid)
          send(
            invalid.type === "access"
              ? { type: "access", seq: invalid.seq, url: null }
              : { type: "result", seq: invalid.seq, result: null, error: update.labels.invalid },
          );

        return;
      }

      switch (request.type) {
        case "close":
          return close();
        case "ready":
          return send(update);
        case "retry":
          return retry();
      }

      if (
        !update.active ||
        (!update.state &&
          !(
            request.type === "access" ||
            (request.type === "command" && request.action.kind.startsWith("device"))
          )) ||
        !registry.get(desktops.command.permissionAtom(environmentId))
      ) {
        if (request.type === "access") send({ type: "access", seq: request.seq, url: null });

        if (request.type === "command")
          send({ type: "result", seq: request.seq, result: null, error: update.labels.denied });

        return;
      }

      if (request.type === "pick") {
        try {
          const file = await pick?.();

          if (file) send({ type: "picked", id: request.id, ...file });
        } catch {
          send({ type: "error", message: update.labels.fileSize });
        }

        return;
      }

      if (request.type === "attach") {
        const bytes = Base64.decode(request.data);

        if (
          update.canAttach &&
          Result.isSuccess(bytes) &&
          bytes.success.length > 0 &&
          bytes.success.length <= 4194304
        ) {
          const name = "desktop." + request.mimeType.split("/")[1];

          if (await attach(bytes.success, name, request.mimeType).catch(() => false))
            return close();
        }

        return send({ type: "error", message: update.labels.attachFailed });
      }

      if (request.type === "share") {
        const bytes = Base64.decode(request.data);

        if (Result.isSuccess(bytes) && bytes.success.length <= 4194304)
          await share(bytes.success, request.name);

        return;
      }

      const { seq } = request;

      if (request.type === "access") {
        const prepared = Option.getOrNull(registry.get(preparedConnection(environmentId)));

        if (!prepared) return send({ type: "access", seq, url: null });

        // A fresh atom per request keeps concurrent viewers from sharing a one-use ticket.
        const accessAtom = runtime.atom(
          resolveDeviceHubAccess({ prepared, hubBasePath: "/api/test-desktop" }),
        );

        const url = await Effect.runPromise(
          AtomRegistry.getResult(registry, accessAtom, { suspendOnWaiting: true }).pipe(
            Effect.map((access) =>
              withDeviceHubQuery(access.wsBase + "/" + encodeURIComponent(request.id), access),
            ),
            Effect.timeout("10 seconds"),
            Effect.orElseSucceed(() => null),
          ),
        );

        return send({ type: "access", seq, url });
      }

      const result = await runAtomCommand(
        registry,
        desktops.command,
        { environmentId, input: { threadId, action: request.action } },
        { reportFailure: false },
      );

      return send(
        Predicate.isTagged(result, "Failure")
          ? { type: "result", seq, result: null, error: String(Cause.squash(result.cause)) }
          : { type: "result", seq, result: result.value, error: null },
      );
    },
  };
}
