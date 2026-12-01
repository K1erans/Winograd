import {
  DesktopLocalMirrorAccessResolutionInputSchema,
  DesktopLocalMirrorCloseFileInputSchema,
  DesktopLocalMirrorFileStatusSchema,
  DesktopLocalMirrorMaterializeFileInputSchema,
  DesktopLocalMirrorMaterializeFileResultSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLocalMirror from "../../localMirror/DesktopLocalMirror.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const materializeLocalMirrorFile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_MATERIALIZE_FILE_CHANNEL,
  payload: DesktopLocalMirrorMaterializeFileInputSchema,
  result: DesktopLocalMirrorMaterializeFileResultSchema,
  handler: Effect.fn("desktop.ipc.localMirror.materializeFile")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.materializeFile(input);
  }),
});

export const closeLocalMirrorFile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_CLOSE_FILE_CHANNEL,
  payload: DesktopLocalMirrorCloseFileInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.closeFile")(function* (input) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.closeFile(input);
  }),
});

export const listLocalMirrorStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_LIST_STATUS_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Array(DesktopLocalMirrorFileStatusSchema),
  handler: Effect.fn("desktop.ipc.localMirror.listStatus")(function* () {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;

    return yield* localMirror.listStatus();
  }),
});

export const resolveLocalMirrorAccess = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOCAL_MIRROR_ACCESS_RESOLVE_CHANNEL,
  payload: DesktopLocalMirrorAccessResolutionInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localMirror.resolveAccess")(function* ({ requestId, access }) {
    const localMirror = yield* DesktopLocalMirror.DesktopLocalMirror;
    yield* localMirror.resolveAccess(requestId, access);
  }),
});
