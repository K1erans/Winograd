import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopApplicationMenu from "../../window/DesktopApplicationMenu.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { SET_ADDON_MENU_CHANNEL } from "../channels.ts";

const MAX_ADDON_MENU_ITEMS = 50;
const MAX_ADDON_MENU_KEY_LENGTH = 512;
const MAX_ADDON_MENU_LABEL_LENGTH = 200;

/** Add-on menu text is data from a remote server: bounded, plain strings, never code. */
export const AddonMenuItems = Schema.Array(
  Schema.Struct({
    key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_ADDON_MENU_KEY_LENGTH)),
    label: Schema.String.check(
      Schema.isPattern(/\S/),
      Schema.isMaxLength(MAX_ADDON_MENU_LABEL_LENGTH),
    ),
    enabled: Schema.Boolean,
  }),
).check(Schema.isMaxLength(MAX_ADDON_MENU_ITEMS));

export const setAddonMenu = DesktopIpc.makeIpcMethod({
  channel: SET_ADDON_MENU_CHANNEL,
  payload: AddonMenuItems,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.addonMenu.set")(function* (items) {
    const menu = yield* DesktopApplicationMenu.DesktopApplicationMenu;

    yield* menu.setAddonItems(items);
  }),
});
