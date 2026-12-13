import { sessionGuard } from "./session.ts";
import { capture as screenCopy } from "./capture.ts";
import { seat } from "./input.ts";

// Run the native indicator, display connection and virtual seat in one child.
// Sharing cannot continue if GTK loses the indicator or the seat goes away.
export const desktop = String.raw`
import ctypes, os, signal, subprocess, sys, json, shutil
from collections import deque
import gi
ctypes.CDLL('libgtk4-layer-shell.so.0', mode=ctypes.RTLD_GLOBAL)
gi.require_version('Gtk4LayerShell','1.0')
gi.require_version('Gtk','4.0')
gi.require_version('Gdk','4.0')
from gi.repository import Gtk4LayerShell as Layer, Gtk, Gdk, Gio, GLib
${seat}
${screenCopy}

${sessionGuard}

def compositor(sock):
    pid,uid,_=struct.unpack('3i',sock.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
    if pid<=0 or uid!=os.getuid():
        raise RuntimeError('Unknown compositor')
    return pid

def unlocked():
    try:
        if not local_unlocked():
            return False
        # A compositor lock can precede (or never update) logind's LockedHint.
        # Match both sockets so a stale environment cannot check another session.
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(.3)
            client.connect(os.path.join(os.environ['XDG_RUNTIME_DIR'],'hypr',instance,'.socket.sock'))
            if compositor(client)!=compositor(device.sock):
                return False
            client.sendall(b'j/monitors')
            with client.makefile('rb') as reply:
                outputs=json.load(reply)
        # The virtual pointer can target an output. Keyboard focus is seat-wide.
        if len(outputs)!=1:
            return False
        output=outputs[0]
        blocked=output['solitaryBlockedBy']
        return (output['name']==connector and output['dpmsStatus'] and
            'LOCK' not in blocked and 'WORKSPACE' not in blocked)
    except Exception:
        return False

instance=os.environ.get('HYPRLAND_INSTANCE_SIGNATURE')
if not instance or 'WAYLAND_SOCKET' in os.environ:
    unavailable('Start Winograd in a local Hyprland session.')
if not shutil.which('grim') or not shutil.which('wtype'):
    unavailable('Install grim and wtype on the host to use Device Desktop.')
Gtk.init()
display=Gdk.Display.get_default()
if not display or not Layer.is_supported():
    unavailable('This Wayland session cannot show the sharing indicator.')
monitors=display.get_monitors()
if not monitors.get_n_items():
    unavailable('No active display is available.')
if monitors.get_n_items()!=1:
    unavailable('Use a single active display on the host to keep keyboard input on the shared screen.')
monitor=monitors.get_item(0)
connector=monitor.get_connector()
if not connector or (len(sys.argv)>1 and connector!=sys.argv[1]):
    unavailable('The selected display is unavailable.')
try:
    device=Wayland(connector)
except Exception:
    unavailable('The compositor does not support screen capture and virtual input.')
if not unlocked():
    unavailable('Unlock the host, turn on the display and check the active Hyprland session.')
if len(sys.argv)==1:
    print(json.dumps(dict(display=connector,detail='')))
    sys.exit(0)

loop=GLib.MainLoop()
window=Gtk.Window(title='Winograd · Sharing desktop',decorated=False,resizable=False)
Layer.init_for_window(window)
Layer.set_namespace(window,'winograd-device-desktop')
Layer.set_monitor(window,monitor)
Layer.set_layer(window,Layer.Layer.OVERLAY)
Layer.set_keyboard_mode(window,Layer.KeyboardMode.NONE)
Layer.set_anchor(window,Layer.Edge.TOP,True)
Layer.set_exclusive_zone(window,-1)
button=Gtk.Button(label='Winograd   •   Sharing this desktop     |     Disconnect')
button.add_css_class('destructive-action')
button.set_size_request(350,42)
window.set_child(button)
geometry=monitor.get_geometry()
width,height=geometry.width,geometry.height
active=visible=presented=False
capturing=direct=capture_path=None
last_frame=None
idle=0
retry=2000

def finish(local=False):
    global active
    active=False
    loop.quit()
    if local:
        send(0,b'disconnect')
    return False

# Name the live capture path before its first frame, for viewer diagnostics.
def present(name,frame):
    global capture_path
    if capture_path!=name:
        send(3,name)
        capture_path=name
    send(1,frame)

def check():
    if not active or not window.get_mapped() or not unlocked():
        return finish()
    return True

def captured(process,result,timer):
    global capturing,last_frame,idle,presented
    GLib.source_remove(timer)
    capturing=None
    try:
        _,data,_=process.communicate_finish(result)
        frame=data.get_data()
        if not process.get_successful() or not frame or not check():
            return finish()
        if visible and not direct:
            duplicate=last_frame==frame
            idle=idle+1 if duplicate else 0
            if not duplicate:
                present(b'grim',frame)
            last_frame=frame
            presented=True
            GLib.timeout_add(150 if idle>10 else 1,capture)
    except Exception:
        finish()

def capture():
    global capturing
    if visible and not capturing and not direct and check():
        try:
            capturing=Gio.Subprocess.new(['grim','-s','1','-c','-o',connector,'-t','jpeg','-'],
                Gio.SubprocessFlags.STDOUT_PIPE)
            capturing.communicate_async(None,None,captured,GLib.timeout_add(2000,finish))
        except Exception:
            finish()
    return False

def resume():
    global direct
    if active and visible and not direct:
        try:
            direct=ScreenCopy()
        except Exception:
            pass
    return False

pending=b''
inputs=deque()
draining=False

def command(fd,condition):
    global pending,visible,last_frame,draining,direct,presented,capture_path
    if condition & (GLib.IO_HUP | GLib.IO_ERR):
        return finish()
    try:
        data=os.read(fd,4096)
        if not data:
            return finish()
        pending+=data
        while b'\n' in pending:
            line,pending=pending.split(b'\n',1)
            event=json.loads(line)
            if event['type']=='visible':
                if visible==event['enabled']:
                    continue
                visible=event['enabled']
                last_frame=capture_path=None
                presented=False
                if visible:
                    if not check():
                        return False
                    try:
                        direct=ScreenCopy()
                    except Exception:
                        capture()
                    continue
                if direct:
                    direct.close()
                    direct=None
                event={'type':'releaseKeys'}
            if event['type']=='releaseKeys':
                # Control may already belong to a different viewer.
                inputs.clear()
                device.input(event,width,height)
            elif visible and presented:
                if len(inputs)>=1024:
                    return finish()
                inputs.append(event)
        if inputs and not draining:
            draining=True
            GLib.idle_add(drain)
        return True
    except Exception:
        return finish()

def drain():
    global draining,idle
    if not check():
        return False
    try:
        # Yield between text helpers and bounded motion bursts. GTK handles
        # Disconnect, control changes and shutdown before the next burst.
        for _ in range(16):
            if not inputs:
                break
            idle=0
            event=inputs.popleft()
            device.input(event,width,height)
            if event['type']=='text':
                break
        draining=bool(inputs)
        return draining
    except Exception:
        return finish()

def start(*_):
    global active
    if active:
        return
    try:
        if not window.get_mapped() or not unlocked():
            return finish()
        device.connect_input()
        active=True
        GLib.io_add_watch(0,GLib.IO_IN|GLib.IO_HUP|GLib.IO_ERR,command)
        GLib.io_add_watch(device.sock.fileno(),GLib.IO_IN|GLib.IO_HUP|GLib.IO_ERR,lambda *_: finish())
        GLib.timeout_add(500,check)
        send(0,b'ready')
    except Exception:
        finish()

button.connect('clicked',lambda *_: finish(True))
window.connect('map',lambda *_: GLib.idle_add(start))
window.connect('unmap',lambda *_: finish())
monitors.connect('items-changed',lambda *_: finish())
monitor.connect('notify::geometry',lambda *_: finish())
GLib.unix_signal_add(GLib.PRIORITY_HIGH,signal.SIGTERM,finish)
window.present()
try:
    loop.run()
finally:
    if direct:
        direct.close()
    if capturing:
        capturing.force_exit()
        capturing.wait(None)
    if hasattr(device,'down'):
        device.input({'type':'releaseKeys'},width,height)
    device.sock.close()
`;
