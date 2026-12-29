// oxlint-disable effecttsgo/node-builtin-import -- Virtual and device desktops drive local processes, sockets and files at the Node boundary.
// Only the native host prompt can designate a remote approver.
import * as NodeChildProcess from "node:child_process";
import * as Schema from "effect/Schema";
import { helperOptions, python, linux, vncDisplay } from "./DeviceDisplay.ts";
import { dialog as nativeDialog } from "./native/permissions.ts";

export const DeviceGrant = Schema.Struct({
  connect: Schema.optionalKey(Schema.Boolean),
  approver: Schema.optionalKey(Schema.Boolean),
  key: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  name: Schema.String.check(Schema.isMaxLength(64)),
});

export type DeviceGrant = typeof DeviceGrant.Type;

const Decision = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("trust"),
    name: Schema.String.check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({ action: Schema.Literal("toggleApprover"), index: Schema.Int }),
  Schema.Struct({ action: Schema.Literal("revoke"), index: Schema.Int }),
  Schema.Struct({ action: Schema.Literal("disable") }),
]);

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Decision));

export type DeviceDecision = typeof Decision.Type;

export function pairingCode(key: string) {
  return key.slice(0, 12).toUpperCase().match(/.{4}/g)?.join("-") ?? "";
}

export function askHost(options: {
  code: string;
  grants: readonly DeviceGrant[];
  signal: AbortSignal;
}): Promise<DeviceDecision | null> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      python,
      ["-I", "-c", linux && vncDisplay === undefined ? dialog : nativeDialog],
      {
        ...helperOptions,
        signal: options.signal,
        timeout: 125000,
        maxBuffer: 16384,
      },
      (error, output) => {
        if (error) {
          reject(error);

          return;
        }

        try {
          resolve(output.trim() ? decode(output.trim()) : null);
        } catch (cause) {
          reject(cause);
        }
      },
    );

    child.stdin
      ?.on("error", () => {})
      .end(
        JSON.stringify({
          code: options.code,
          grants: options.grants.map((g) => ({
            name: g.name,
            connect: !!g.connect,
            approver: !!g.approver,
            code: pairingCode(g.key),
          })),
        }),
      );
  });
}

const dialog = String.raw`import json, sys, gi
gi.require_version("Gtk","4.0")
from gi.repository import Gtk, GLib
config=json.load(sys.stdin)
code=config["code"]
grants=config["grants"]
loop=GLib.MainLoop()
window=Gtk.Window(title="Winograd · Device Desktop", default_width=460)
body=Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
for side in ("top","bottom","start","end"):
    getattr(body, "set_margin_"+side)(20)
window.set_child(body)

def label(text):
    body.append(Gtk.Label(label=text,wrap=True,xalign=0,max_width_chars=55))

def finish(**response):
    if response:
        print(json.dumps(response),flush=True)
    loop.quit()

def button(text,action):
    widget=Gtk.Button(label=text)
    widget.connect("clicked",lambda _: action())
    return widget

if code:
    label("Allow control of this computer?")
    label("An approved client can see your screen, use your keyboard and mouse, and change real files whenever your session is available. It can return without asking.")
    label("Enter the code shown on your other device. Leave this window closed if you did not request access.")
    entry=Gtk.Entry(placeholder_text="Device code",max_length=16)
    name=Gtk.Entry(placeholder_text="Name this device",max_length=64)
    body.append(entry)
    body.append(name)
    accept=button("Enable and trust this device",lambda: finish(action="trust",name=name.get_text().strip()))
    accept.set_sensitive(False)
    def update(*_):
        match=entry.get_text().upper().replace("-","").replace(" ","")==code.replace("-","")
        accept.set_sensitive(match and bool(name.get_text().strip()))
    entry.connect("changed",update)
    name.connect("changed",update)
    body.append(accept)
else:
    label("Device Desktop access")
if grants:
    label("Trusted clients · Approvers can grant desktop control to other T3 Connect devices.")
    items=Gtk.Box(orientation=Gtk.Orientation.VERTICAL,spacing=6)
    for i,g in enumerate(grants):
        row=Gtk.Box(spacing=8)
        row.append(Gtk.Label(label=g["name"]+" · "+g["code"],xalign=0,hexpand=True,
                             ellipsize=3,max_width_chars=40))
        if g["connect"]:
            row.append(button("Remove approver" if g["approver"] else "Make approver",lambda i=i: finish(action="toggleApprover",index=i)))
        row.append(button("Revoke",lambda i=i: finish(action="revoke",index=i)))
        items.append(row)
    scroller=Gtk.ScrolledWindow(min_content_height=min(185,len(grants)*48))
    scroller.set_child(items)
    body.append(scroller)
    body.append(button("Turn off and remove all approvals",lambda: finish(action="disable")))
body.append(button("Close",finish))
window.connect("close-request",lambda *_: finish())
GLib.timeout_add_seconds(120,finish)
window.present()
loop.run()
`;
