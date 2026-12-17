import * as Schema from "effect/Schema";
import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const Id = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/));
const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const Path = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));
const Manifest = Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)));
const Paths = Schema.Array(Path).check(Schema.isMaxLength(256));
const IdleHours = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8760 }));

const Display = {
  width: Schema.Int.check(Schema.isBetween({ minimum: 640, maximum: 3840 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 480, maximum: 2160 })),
};

export const DesktopHost = Schema.Struct({
  status: Schema.Literals(["unavailable", "missing", "installing", "ready", "failed"]),
  source: Schema.String,
  location: Schema.String,
  download: Schema.String,
  log: Schema.String,
});

export type DesktopHost = typeof DesktopHost.Type;

// A machine desktop boots its own firmware and installer instead of the
// prepared Linux image, so it has no in-guest helper.
export const DesktopMachine = Schema.Struct({
  os: Schema.Literals(["windows", "linux", "other"]),
  isoId: Schema.optionalKey(Id),
  network: Schema.Boolean,
  memoryMb: Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65536 })),
  cpus: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })),
  diskGb: Schema.Int.check(Schema.isBetween({ minimum: 8, maximum: 1024 })),
});

export type DesktopMachine = typeof DesktopMachine.Type;

export const DesktopIso = Schema.Struct({
  id: Id,
  name: Name,
  size: Schema.Int,
});

export type DesktopIso = typeof DesktopIso.Type;

const DesktopIdentity = {
  id: Id,
  name: Name,
  build: Schema.String,
  projectId: ProjectId,
  machine: Schema.optionalKey(DesktopMachine),
  ...Display,
};

export const DesktopSnapshot = Schema.Struct(DesktopIdentity);

export type DesktopSnapshot = typeof DesktopSnapshot.Type;

export const DesktopSession = Schema.Struct({
  ...DesktopIdentity,
  threadId: ThreadId,
  status: Schema.Literals(["starting", "running", "stopped", "failed"]),
  log: Schema.String,
  kept: Schema.Boolean,
  idleHours: IdleHours,
  expiresAt: Schema.NullOr(Schema.Int),
  viewers: Schema.Int,
  recording: Schema.Boolean,
});

export type DesktopSession = typeof DesktopSession.Type;

export const DesktopInventory = Schema.Array(
  Schema.Struct({
    id: Id,
    name: Name,
    projectId: ProjectId,
    threadId: ThreadId,
    status: DesktopSession.fields.status,
  }),
);

export type DesktopInventory = typeof DesktopInventory.Type;

export const DesktopState = Schema.Struct({
  host: DesktopHost,
  sessions: Schema.Array(DesktopSession),
  snapshots: Schema.Array(DesktopSnapshot),
  // Present only when the host can boot installer images.
  isos: Schema.optionalKey(Schema.Array(DesktopIso)),
});

export type DesktopState = typeof DesktopState.Type;

export const DesktopLaunch = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("empty") }),
  Schema.Struct({
    kind: Schema.Literal("command"),
    command: TrimmedNonEmptyString.check(Schema.isMaxLength(8192)),
    paths: Paths,
  }),
  Schema.Struct({ kind: Schema.Literal("build"), path: Path, paths: Paths }),
]);

export type DesktopLaunch = typeof DesktopLaunch.Type;

const GrantId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const DeviceDesktopStatus = Schema.Struct({
  remote: Schema.optionalKey(Schema.Literals(["available", "pending"])),
  requests: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Id, name: Name }))),
  clients: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: GrantId,
        name: Schema.String,
        current: Schema.Boolean,
      }),
    ),
  ),
  revokeOnly: Schema.optionalKey(Schema.Boolean),
  status: Schema.Literals(["disabled", "approval", "ready", "unavailable", "denied", "busy"]),
  code: Schema.String,
  display: Schema.String,
  detail: Schema.String,
});

export type DeviceDesktopStatus = typeof DeviceDesktopStatus.Type;

export const DesktopAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("deviceStatus") }),
  Schema.Struct({ kind: Schema.Literal("deviceAccess") }),
  Schema.Struct({ kind: Schema.Literal("deviceRequest") }),
  Schema.Struct({ kind: Schema.Literal("deviceDeny"), id: Id }),
  Schema.Struct({
    kind: Schema.Literal("deviceApprove"),
    id: Id,
    code: Schema.String.check(Schema.isMaxLength(16)),
  }),
  Schema.Struct({ kind: Schema.Literal("deviceRevoke"), id: GrantId }),
  Schema.Struct({ kind: Schema.Literal("deviceConnect"), display: Name }),
  Schema.Struct({ kind: Schema.Literals(["setup", "cancelSetup", "removeSetup"]) }),
  Schema.Struct({ kind: Schema.Literal("plan"), launch: DesktopLaunch }),
  Schema.Struct({
    kind: Schema.Literal("launch"),
    requestId: Id,
    manifest: Manifest,
    name: Name,
    launch: DesktopLaunch,
    idleHours: IdleHours,
    snapshotId: Schema.optionalKey(Id),
    machine: Schema.optionalKey(DesktopMachine),
  }),
  Schema.Struct({
    kind: Schema.Literals(["stop", "cancel", "discard", "resume", "keep", "extend"]),
    id: Id,
  }),
  Schema.Struct({ kind: Schema.Literal("snapshot"), id: Id, name: Name }),
  Schema.Struct({
    kind: Schema.Literal("restart"),
    id: Id,
    manifest: Manifest,
    launch: DesktopLaunch,
  }),
  Schema.Struct({ kind: Schema.Literal("restore"), id: Id, snapshotId: Id }),
  Schema.Struct({ kind: Schema.Literal("deleteSnapshot"), snapshotId: Id }),
  Schema.Struct({ kind: Schema.Literal("addIso"), path: Path }),
  Schema.Struct({ kind: Schema.Literal("deleteIso"), isoId: Id }),
]);

export type DesktopAction = typeof DesktopAction.Type;

export const DesktopCommandInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  action: DesktopAction,
});

export type DesktopCommandInput = typeof DesktopCommandInput.Type;

export const DesktopCommandResult = Schema.Struct({
  device: Schema.optionalKey(DeviceDesktopStatus),
  id: Schema.optionalKey(
    Schema.Union([Id, Schema.String.check(Schema.isPattern(/^device-[a-f0-9-]{36}$/))]),
  ),
  manifest: Manifest,
  files: Schema.optionalKey(Schema.Array(Path)),
});

export type DesktopCommandResult = typeof DesktopCommandResult.Type;

export class DesktopError extends Schema.TaggedError<DesktopError>()("DesktopError", {
  reason: Schema.Literals([
    "workspace",
    "files",
    "unavailable",
    "busy",
    "storage",
    "runtime",
    "limit",
  ]),
}) {
  override get message() {
    switch (this.reason) {
      case "workspace":
        return "Select a project thread with an available workspace.";
      case "files":
        return "Review the selection again. Files may have changed, contain private data or exceed the desktop transfer limits.";
      case "unavailable":
        return "The requested desktop, snapshot or host is unavailable.";
      case "busy":
        return "Another desktop operation is in progress. Try again when it finishes.";
      case "storage":
        return "Desktop storage is unavailable. Check the host disk and file permissions.";
      case "runtime":
        return "The desktop operation failed. Check the host and session logs.";
      case "limit":
        return "The host has reached its desktop limit. Stop or discard an unused desktop.";
    }
  }
}

const TransferName = Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[^/\\\x00-\x1f]{1,255}$/));
const Text = Schema.String.check(Schema.isMaxLength(65536));

export const DesktopInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("pointer"),
    x: Schema.Finite,
    y: Schema.Finite,
    buttons: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 31 })),
  }),
  Schema.Struct({ type: Schema.Literal("wheel"), deltaX: Schema.Finite, deltaY: Schema.Finite }),
  Schema.Struct({
    type: Schema.Literal("key"),
    code: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]{1,48}$/)),
    down: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literals(["text", "paste"]), text: Text }),
  Schema.Struct({ type: Schema.Literals(["copy", "releaseKeys"]) }),
  Schema.Struct({ type: Schema.Literal("resize"), ...Display }),
  Schema.Struct({
    type: Schema.Literal("upload"),
    name: TransferName,
    data: Schema.String.check(
      Schema.isMaxLength(5592408),
      Schema.isPattern(/^[A-Za-z0-9+/]*={0,2}$/),
    ),
  }),
  Schema.Struct({ type: Schema.Literal("download"), name: TransferName }),
]);

export type DesktopInput = typeof DesktopInput.Type;
