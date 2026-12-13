import { keyCodes } from "./input.ts";
import { sessionGuard } from "./session.ts";

// The portal owns monitor selection, capture and input as one local consent
// session. Never use a restore token or redirect input to another stream.
export const portal = String.raw`
import gi, json, os, signal, struct, sys
gi.require_version('Gtk','4.0')
gi.require_version('Gdk','4.0')
gi.require_version('Gst','1.0')
gi.require_version('Xdp','1.0')
from gi.repository import Gtk, Gdk, Gio, GLib, Gst, Xdp
${sessionGuard}
${keyCodes}

Gtk.init()
Gst.init(None)
display=Gdk.Display.get_default()
if not display or display.get_monitors().get_n_items()!=1:
    unavailable('Use one active display on the host.')
monitors=display.get_monitors()
monitor=monitors.get_item(0)
connector=monitor.get_connector()
geometry=monitor.get_geometry()
width,height=geometry.width,geometry.height
if not connector or (len(sys.argv)>1 and connector!=sys.argv[1]):
    unavailable('The selected display is unavailable.')

devices=Xdp.DeviceType.KEYBOARD | Xdp.DeviceType.POINTER
try:
    user=Gio.bus_get_sync(Gio.BusType.SESSION,None)
    def properties(name):
        return user.call_sync('org.freedesktop.portal.Desktop','/org/freedesktop/portal/desktop',
            'org.freedesktop.DBus.Properties','GetAll',GLib.Variant('(s)',('org.freedesktop.portal.'+name,)),
            None,Gio.DBusCallFlags.NONE,1200,None).unpack()[0]
    if properties('RemoteDesktop')['AvailableDeviceTypes'] & devices != devices:
        raise RuntimeError()
    casts=properties('ScreenCast')
    if not (casts['AvailableSourceTypes'] & 1 and casts['AvailableCursorModes'] & 2):
        raise RuntimeError()
except Exception:
    unavailable('This Wayland session needs the Remote Desktop and ScreenCast portals with keyboard, pointer and cursor capture.')
for plugin in ['pipewiresrc','videorate','videoconvert','videoscale','jpegenc','appsink']:
    if not Gst.ElementFactory.find(plugin):
        unavailable('Install the GStreamer PipeWire, base and good plugins on the host.')
if not local_unlocked():
    unavailable('Unlock the active local Wayland session.')
if len(sys.argv)==1:
    print(json.dumps(dict(display=connector,detail='After connecting, approve the system screen-sharing prompt on the host.')))
    sys.exit(0)

loop=GLib.MainLoop()
portal=Xdp.Portal.new()
cancel=Gio.Cancellable()
window=Gtk.Window(title='Winograd · Sharing desktop',resizable=False)
button=Gtk.Button(label='Winograd   •   Sharing this desktop     |     Disconnect')
button.add_css_class('destructive-action')
button.set_size_request(350,42)
window.set_child(button)
remote=pipe=stream=previous=None
visible=presented=False
held=set()
buttons=0

def finish(local=False):
    global visible
    visible=False
    loop.quit()
    if local:
        send(0,b'disconnect')
    return False

def check():
    try:
        if window.get_mapped() and local_unlocked() and (
                not remote or remote.get_session_state()!=Xdp.SessionState.CLOSED):
            return True
    except Exception:
        pass
    return finish()

def show():
    global presented,previous
    try:
        if not visible or not check():
            return False
        sample=sink.emit('try-pull-sample',0)
        if sample:
            buf=sample.get_buffer()
            frame=buf.extract_dup(0,buf.get_size())
            if frame!=previous:
                send(1,frame)
                previous=frame
                presented=True
    except Exception:
        return finish()
    return False

def sample_ready(*_):
    GLib.idle_add(show)
    return Gst.FlowReturn.OK

def connected(session,result,*_):
    global pipe,sink,stream,logical_width,logical_height
    try:
        if not session.start_finish(result) or not check() or session.get_devices() & devices != devices:
            return finish()
        (stream,props),=session.get_streams().unpack()
        logical_width,logical_height=props['size']
        if props.get('source_type')!=1 or min(logical_width,logical_height)<=0:
            return finish()
        fd=session.open_pipewire_remote()
        if fd<0:
            return finish()
        pipe=Gst.parse_launch('pipewiresrc name=source fd=%d path=%d ! videorate drop-only=true max-rate=60 ! '
            'videoscale ! videoconvert n-threads=2 ! video/x-raw,format=I420,width=%d,height=%d ! '
            'jpegenc quality=88 ! appsink name=frames emit-signals=true sync=false max-buffers=1 drop=true'
            %(fd,stream,width,height))
        source=pipe.get_by_name('source')
        # Revisit the last change if it fell between two video ticks.
        if source.find_property('keepalive-time'):
            source.set_property('keepalive-time',250)
        sink=pipe.get_by_name('frames')
        sink.connect('new-sample',sample_ready)
        events=pipe.get_bus()
        events.add_signal_watch()
        for name in ('message::error','message::eos'):
            events.connect(name,lambda *_: finish())
        if pipe.set_state(Gst.State.PLAYING)==Gst.StateChangeReturn.FAILURE:
            return finish()
        GLib.timeout_add_seconds(10,lambda: False if presented else finish())
    except Exception:
        finish()

def created(owner,result,*_):
    global remote
    try:
        remote=owner.create_remote_desktop_session_finish(result)
        remote.connect('closed',lambda *_: finish())
        remote.start(None,cancel,connected)
    except Exception:
        finish()

def pressed(mask):
    global buttons
    for bit,code in [(1,272),(2,273),(4,274),(8,275),(16,276)]:
        if (buttons^mask)&bit:
            remote.pointer_button(code,Xdp.ButtonState.PRESSED if mask&bit else Xdp.ButtonState.RELEASED)
    buttons=mask

def key(code,down):
    if code is None or down==(code in held):
        return
    remote.keyboard_key(False,code,Xdp.KeyState.PRESSED if down else Xdp.KeyState.RELEASED)
    (held.add if down else held.discard)(code)

def dispatch(event):
    global visible
    kind=event['type']
    if kind=='visible':
        if not event['enabled']:
            return finish()
        if not visible:
            visible=True
            portal.create_remote_desktop_session(devices,Xdp.OutputType.MONITOR,Xdp.RemoteDesktopFlags(0),
                Xdp.CursorMode.EMBEDDED,cancel,created)
        return
    if not presented:
        return
    if kind=='releaseKeys':
        pressed(0)
        for code in list(held):
            key(code,False)
    elif kind=='pointer':
        x=max(0,min(width-1,event['x']))*logical_width/width
        y=max(0,min(height-1,event['y']))*logical_height/height
        remote.pointer_position(stream,x,y)
        pressed(event['buttons'])
    elif kind=='wheel':
        remote.pointer_axis(False,event['deltaX'],event['deltaY'])
        remote.pointer_axis(True,0,0)
    elif kind=='key':
        key(codes.get(event['code']),event['down'])
    elif kind=='text' and 0<len(event['text'])<=16:
        for char in event['text']:
            code=Gdk.unicode_to_keyval(ord(char))
            remote.keyboard_key(True,code,Xdp.KeyState.PRESSED)
            remote.keyboard_key(True,code,Xdp.KeyState.RELEASED)

pending=b''
def command(fd,condition):
    global pending
    if condition & (GLib.IO_HUP|GLib.IO_ERR) or not check():
        return finish()
    try:
        data=os.read(fd,4096)
        if not data:
            return finish()
        pending+=data
        while b'\n' in pending:
            line,pending=pending.split(b'\n',1)
            dispatch(json.loads(line))
        return True
    except Exception:
        return finish()

def ready():
    if check():
        GLib.io_add_watch(0,GLib.IO_IN|GLib.IO_HUP|GLib.IO_ERR,command)
        GLib.timeout_add(500,check)
        GLib.timeout_add_seconds(120,lambda: False if presented else finish())
        send(0,b'ready')
        send(3,b'portal')
    return False

button.connect('clicked',lambda *_: finish(True))
window.connect('close-request',lambda *_: finish(True))
window.connect('map',lambda *_: GLib.idle_add(ready))
window.connect('unmap',lambda *_: finish())
monitors.connect('items-changed',lambda *_: finish())
monitor.connect('notify::geometry',lambda *_: finish())
GLib.unix_signal_add(GLib.PRIORITY_HIGH,signal.SIGTERM,finish)
window.present()
try:
    loop.run()
finally:
    cancel.cancel()
    if remote and remote.get_session_state()==Xdp.SessionState.ACTIVE:
        dispatch({'type':'releaseKeys'})
    if remote:
        remote.close()
    if pipe:
        pipe.set_state(Gst.State.NULL)
`;
