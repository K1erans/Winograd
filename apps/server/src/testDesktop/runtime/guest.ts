// Installed only in the guest. The virtio port is the sole link to the host.
export const bridge = String.raw`import base64, json, os, pathlib, select, signal, struct, subprocess as sp, tempfile, threading, time
import gi
gi.require_version("Gst", "1.0")
from gi.repository import Gst
from Xlib import X, XK, display
from Xlib.ext import damage, xfixes, xtest

Gst.init(None)
channel = os.open('/dev/vport0p1', os.O_RDWR)
write_lock = threading.Lock()

def send(tag, data):
    with write_lock:
        frame = memoryview(struct.pack('>BI', tag, len(data)) + data)
        while frame:
            frame = frame[os.write(channel, frame):]

def reply(kind, **body):
    send(0, json.dumps(dict(type=kind, **body)).encode())

# Wait between reads, not after acquiring a new picture. Sampling X at a
# separate 60 Hz clock can skip a redraw even when the guest keeps up.
class Changes:
    def __init__(self):
        self.connection = display.Display()
        self.root = self.connection.screen().root
        self.connection.damage_query_version()
        self.connection.xfixes_query_version()
        self.watch = self.root.damage_create(damage.DamageReportNonEmpty)
        self.connection.xfixes_select_cursor_input(self.root, xfixes.XFixesDisplayCursorNotifyMask)
        self.stopped = threading.Event()
        self.previous = None
        self.due = 0

    def wait(self, changed):
        if changed:
            self.stopped.wait(max(0, self.due - time.monotonic()))
        while not self.stopped.is_set():
            point = self.root.query_pointer()
            position = (point.root_x, point.root_y)
            if self.connection.pending_events() or position != self.previous:
                self.previous = position
                while self.connection.pending_events():
                    self.connection.next_event()
                self.connection.damage_subtract(self.watch)
                self.connection.sync()
                # Keep a fixed clock through short scheduling delays. After a
                # longer pause, resume immediately without building a backlog.
                if changed:
                    self.due = max(self.due + 1/60, time.monotonic())
                return
            # The cursor can move without an XDamage notification.
            select.select([self.connection.fileno()], [], [], 1/60)

def capture(source, tag):
    pipe = Gst.parse_launch(source + " ! appsink name=sink emit-signals=true sync=false max-buffers=1 drop=true")
    changes = Changes() if tag == 1 else None
    previous = None
    def sample(sink):
        nonlocal previous
        buf = sink.emit("pull-sample").get_buffer()
        data = buf.extract_dup(0, buf.get_size())
        if changes:
            changed = data != previous
            if changed:
                send(tag, data)
                previous = data
            changes.wait(changed)
        elif data.strip(b'\0'):
            send(tag, data)
        return Gst.FlowReturn.OK
    pipe.get_by_name("sink").connect("new-sample", sample)
    if pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
        raise RuntimeError("Capture unavailable")
    def stop():
        if changes:
            changes.stopped.set()
        pipe.set_state(Gst.State.NULL)
        if changes:
            changes.connection.close()
    return stop

video = audio = None
def stream(visible, sound):
    global video, audio
    if not visible and video:
        video()
        video = None
    if not sound and audio:
        audio()
        audio = None
    if visible and not video:
        # Changes already waits for XDamage. Asking ximagesrc to track and
        # reconstruct the same regions adds a second copy during scrolling.
        video = capture("ximagesrc use-damage=false show-pointer=true ! video/x-raw,framerate=120/1 ! videoconvert n-threads=2 ! video/x-raw,format=I420 ! jpegenc quality=85", 1)
    if sound and not audio:
        audio = capture("pulsesrc device=desktop.monitor buffer-time=40000 latency-time=10000 ! audio/x-raw,format=S16LE,channels=1,rate=48000", 2)

def resize(w, h):
    visible, sound = bool(video), bool(audio)
    stream(False, sound)
    try:
        name = "desktop-%dx%d" % (w, h)
        if name not in sp.check_output(["xrandr", "--query"]).decode():
            timing = [(w+160)*(h+45)*60/1e6,w,w+48,w+80,w+160,h,h+3,h+8,h+45]
            sp.run(["xrandr", "--newmode", name] + list(map(str, timing)), check=True)
            sp.run(["xrandr", "--addmode", "DUMMY0", name], check=True)
        sp.run(["xrandr", "--output", "DUMMY0", "--mode", name], check=True)
    finally:
        stream(visible, sound)

d = display.Display()
buttons = 0
keys = set()
symbols = dict(Enter='Return', Backspace='BackSpace', Space='space', CapsLock='Caps_Lock',
    ControlLeft='Control_L', ControlRight='Control_R', ShiftLeft='Shift_L', ShiftRight='Shift_R',
    AltLeft='Alt_L', AltRight='Alt_R', MetaLeft='Super_L', MetaRight='Super_R',
    PageDown='Next', PageUp='Prior', Minus='minus', Equal='equal', Backquote='grave',
    BracketLeft='bracketleft', BracketRight='bracketright', Backslash='backslash',
    Semicolon='semicolon', Quote='apostrophe', Comma='comma', Period='period', Slash='slash',
    NumpadEnter='KP_Enter', NumpadAdd='KP_Add', NumpadSubtract='KP_Subtract', NumpadMultiply='KP_Multiply',
    NumpadDivide='KP_Divide', NumpadDecimal='KP_Decimal', NumLock='Num_Lock', ContextMenu='Menu')
def key(code, down):
    if code.startswith('Key'):
        sym = code[3:].lower()
    elif code.startswith('Digit'):
        sym = code[5:]
    elif code.startswith('Arrow'):
        sym = code[5:]
    elif code.startswith('Numpad') and code[6:].isdigit():
        sym = 'KP_' + code[6:]
    else:
        sym = symbols.get(code, code)
    k = d.keysym_to_keycode(XK.string_to_keysym(sym))
    if k:
        xtest.fake_input(d, X.KeyPress if down else X.KeyRelease, k)
        (keys.add if down else keys.discard)(k)
def press(mask):
    global buttons
    for bit, k in [(1,1),(2,3),(4,2),(8,8),(16,9)]:
        if (buttons ^ mask) & bit:
            xtest.fake_input(d, X.ButtonPress if mask & bit else X.ButtonRelease, k)
    buttons = mask

home = pathlib.Path.home()
transfers = home / 'Desktop' / 'Transfers'
transfers.mkdir(parents=True, exist_ok=True)
app = staging = None

def path_in(folder, name):
    path = pathlib.Path(name)
    if path.is_absolute() or '..' in path.parts or not path.parts:
        raise ValueError()
    return folder / path

def launch(action):
    global app
    if action['kind'] == 'build':
        command = [str(path_in(staging, action['path']))]
    else:
        command = ['/bin/sh', '-lc', action['command']]
    if app:
        try:
            os.killpg(app.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    app = sp.Popen(command, cwd=staging, start_new_session=True, stdout=sp.PIPE, stderr=sp.STDOUT)
    def report(p):
        for chunk in iter(lambda: p.stdout.read1(1024), b''):
            reply('log', text=chunk.decode(errors='replace'))
        reply('log', text='Exited with status %d' % p.wait())
    threading.Thread(target=report, args=(app,), daemon=True).start()

reply('ready')
with os.fdopen(channel, 'rb', closefd=False) as incoming:
    for raw in incoming:
        m = json.loads(raw)
        t = m['type']
        try:
            if t == 'stream':
                stream(m['visible'], m['audio'])
            elif t == 'resize':
                resize(m['width'], m['height'])
            elif t == 'pointer':
                xtest.fake_input(d, X.MotionNotify, x=m['x'], y=m['y'])
                press(m['buttons'])
            elif t == 'key':
                key(m['code'], m['down'])
            elif t == 'wheel':
                for axis, base in [('deltaY',4), ('deltaX',6)]:
                    delta = m[axis]
                    if delta:
                        k = base + int(delta > 0)
                        for _ in range(min(12, 1+int(abs(delta)//120))):
                            xtest.fake_input(d, X.ButtonPress, k)
                            xtest.fake_input(d, X.ButtonRelease, k)
            elif t == 'releaseKeys':
                press(0)
                for k in keys:
                    xtest.fake_input(d, X.KeyRelease, k)
                keys.clear()
            elif t == 'text':
                for index, line in enumerate(m['text'].replace('\r\n','\n').replace('\r','\n').split('\n')):
                    if index:
                        key("Enter", True)
                        key("Enter", False)
                        d.sync()
                    if line:
                        sp.run(['xdotool','type','--clearmodifiers','--delay','0','--file','-'],input=line.encode(),timeout=5,check=True)
            elif t == 'paste':
                sp.run(['xclip','-selection','clipboard','-i'],input=m['text'].encode(),timeout=5,check=True)
            elif t == 'copy':
                text = sp.check_output(['xclip','-selection','clipboard','-o'],timeout=5)
                reply('clipboard', transfer=m['transfer'],text=text[:262144].decode(errors='replace'))
            elif t == 'upload':
                path_in(transfers, m['name']).write_bytes(base64.b64decode(m['data']))
            elif t == 'download':
                with path_in(transfers, m['name']).open('rb') as f:
                    data = f.read(4194305)
                if len(data) > 4194304:
                    raise ValueError()
                reply('file', transfer=m['transfer'],name=m['name'],data=base64.b64encode(data).decode())
            elif t == 'begin':
                staging = pathlib.Path(tempfile.mkdtemp(prefix='Build-',dir=home / 'Desktop'))
            elif t == 'file':
                target = path_in(staging, m['path'])
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open('ab' if m['append'] else 'wb') as f:
                    f.write(base64.b64decode(m['data']))
                target.chmod(0o700 if m['executable'] else 0o600)
            elif t == 'launch':
                launch(m['action'])
            elif t == 'sync':
                os.sync()
            elif t == 'stop':
                os.sync()
                break
            d.flush()
            if 'request' in m:
                reply('done', request=m['request'], ok=True)
        except Exception as error:
            if 'request' in m:
                reply('done', request=m['request'], ok=False)
            reply('error', **({'transfer': m['transfer']} if 'transfer' in m else {}),message=t + ': ' + str(error)[:200])
`;
