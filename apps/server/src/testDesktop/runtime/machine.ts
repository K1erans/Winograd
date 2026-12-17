import type { DesktopMachine } from "@t3tools/contracts";

// Machine desktops boot an installer image under UEFI. QEMU draws the screen,
// so a bridge beside it speaks the guest helper's protocol instead of the guest.
export const machineContainerfile = String.raw`
FROM docker.io/library/debian@sha256:ab3b3c8c5159eebfca4376430132d53c4d425f869c765ecbe47177a030da575d
RUN apt-get -o Acquire::Retries=3 update && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
  qemu-system-x86 seabios ipxe-qemu ovmf swtpm python3 python3-pil && rm -rf /var/lib/apt/lists/*
`;

export const machineVars = (machine: DesktopMachine) =>
  machine.os === "windows"
    ? "/usr/share/OVMF/OVMF_VARS_4M.ms.fd"
    : "/usr/share/OVMF/OVMF_VARS_4M.fd";

export function machineArgs(
  machine: DesktopMachine,
  options: { kvm: boolean; iso: boolean; width: number; height: number },
) {
  const windows = machine.os === "windows";
  // Windows has no inbox virtio drivers, so it gets AHCI and an Intel NIC.
  const disk = machine.os === "linux" ? "virtio-blk-pci" : "ide-hd,bus=ide.1";
  const nic = machine.os === "linux" ? "virtio-net-pci" : "e1000e";

  return [
    "qemu-system-x86_64",
    "-accel",
    options.kvm ? "kvm" : "tcg,thread=multi",
    "-cpu",
    options.kvm ? "host" : "max",
    "-machine",
    windows ? "q35,smm=on" : "q35",
    ...(windows ? ["-global", "driver=cfi.pflash01,property=secure,value=on"] : []),
    "-smp",
    String(machine.cpus),
    "-m",
    String(machine.memoryMb),
    "-nodefaults",
    "-no-user-config",
    "-rtc",
    windows ? "base=localtime" : "base=utc",
    "-drive",
    "if=pflash,format=raw,unit=0,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M" +
      (windows ? ".ms" : "") +
      ".fd",
    "-drive",
    "if=pflash,format=raw,unit=1,file=/state/vars.fd",
    "-device",
    "VGA,edid=on,xres=" + options.width + ",yres=" + options.height,
    "-device",
    "qemu-xhci",
    "-device",
    "usb-tablet",
    "-drive",
    "file=/guest.raw,if=none,id=disk,format=raw",
    "-device",
    disk + ",drive=disk,bootindex=1",
    ...(options.iso
      ? [
          "-drive",
          "file=/install.iso,if=none,id=cd,media=cdrom,readonly=on",
          "-device",
          "ide-cd,drive=cd,bus=ide.0,bootindex=0",
        ]
      : []),
    ...(windows
      ? [
          "-chardev",
          "socket,id=tpm,path=/control/tpm",
          "-tpmdev",
          "emulator,id=tpm0,chardev=tpm",
          "-device",
          "tpm-tis,tpmdev=tpm0",
        ]
      : []),
    ...(machine.network ? ["-nic", "user,model=" + nic] : ["-nic", "none"]),
    "-display",
    "none",
    "-vnc",
    "unix:/control/vnc",
    "-qmp",
    "unix:/control/qmp,server=on,wait=off",
    "-qmp",
    "unix:/control/monitor,server=on,wait=off",
  ];
}

// Runs beside QEMU in the container: VNC in, JPEG frames out on stdout.
export const machineBridge = String.raw`import io, json, os, signal, socket, struct, subprocess as sp, sys, threading, time
from PIL import Image

config = json.loads(sys.argv[1])
out = sys.stdout.buffer
out_lock = threading.Lock()

def send(tag, data):
    with out_lock:
        out.write(struct.pack('>BI', tag, len(data)) + data)
        out.flush()

def reply(kind, **body):
    send(0, json.dumps(dict(type=kind, **body)).encode())

def connect(path, child):
    while not os.path.exists(path):
        if child.poll() is not None:
            sys.exit(1)
        time.sleep(0.05)
    s = socket.socket(socket.AF_UNIX)
    s.connect(path)
    return s

children = []
if config['tpm']:
    os.makedirs('/state/tpm', exist_ok=True)
    tpm = sp.Popen(['swtpm', 'socket', '--tpm2', '--tpmstate', 'dir=/state/tpm',
        '--ctrl', 'type=unixio,path=/control/tpm', '--terminate'], stdin=sp.DEVNULL, stdout=sp.DEVNULL)
    children.append(tpm)
    while not os.path.exists('/control/tpm'):
        if tpm.poll() is not None:
            sys.exit(1)
        time.sleep(0.05)
qemu = sp.Popen(config['qemu'], stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.PIPE)
children.append(qemu)

# PID 1 ignores signals without a handler, so forward the engine's stop to QEMU.
def terminate(*_):
    for child in children:
        child.terminate()
signal.signal(signal.SIGTERM, terminate)
signal.signal(signal.SIGINT, terminate)

def logs():
    for line in qemu.stderr:
        reply('log', text=line.decode(errors='replace')[:1000])
threading.Thread(target=logs, daemon=True).start()

qmp = connect('/control/qmp', qemu)
qmp.makefile('rb').readline()
qmp_lock = threading.Lock()
def monitor(command):
    with qmp_lock:
        qmp.sendall(json.dumps(dict(execute=command)).encode() + b'\n')
monitor('qmp_capabilities')

vnc = connect('/control/vnc', qemu)
vnc_in = vnc.makefile('rb')
vnc_lock = threading.Lock()
def read(n):
    data = vnc_in.read(n)
    if len(data) != n:
        raise EOFError()
    return data
def write(data):
    with vnc_lock:
        vnc.sendall(data)

if not read(12).startswith(b'RFB 003.'):
    sys.exit(1)
write(b'RFB 003.008\n')
if 1 not in read(read(1)[0]):
    sys.exit(1)
write(b'\x01')
if read(4) != b'\0\0\0\0':
    sys.exit(1)
write(b'\x01')
width, height = struct.unpack('>HH', read(4))
read(16)
read(struct.unpack('>I', read(4))[0])
# Little-endian BGRX pixels, raw rectangles, desktop resizes and QEMU's raw key codes.
write(struct.pack('>BxxxBBBBHHHBBBxxx', 0, 32, 24, 0, 1, 255, 255, 255, 16, 8, 0))
write(struct.pack('>BxH3i', 2, 3, 0, -223, -258))
frame = bytearray(width * height * 4)

state = threading.Condition()
visible = False
fresh = True

def updates():
    global width, height, frame, fresh
    due = 0
    while True:
        with state:
            while not visible:
                state.wait()
            incremental = 0 if fresh else 1
            fresh = False
        write(struct.pack('>BBHHHH', 3, incremental, 0, 0, width, height))
        changed = False
        while True:
            kind = read(1)[0]
            if kind == 0:
                read(1)
                for _ in range(struct.unpack('>H', read(2))[0]):
                    x, y, w, h, encoding = struct.unpack('>HHHHi', read(12))
                    if encoding == 0:
                        data = read(w * h * 4)
                        row = width * 4
                        for line in range(h):
                            start = (y + line) * row + x * 4
                            frame[start:start + w * 4] = data[line * w * 4:(line + 1) * w * 4]
                        changed = True
                    elif encoding == -223:
                        width, height = w, h
                        frame = bytearray(w * h * 4)
                        with state:
                            fresh = True
                    elif encoding != -258:
                        sys.exit(1)
                break
            elif kind == 1:
                read(3)
                read(struct.unpack('>H', read(2))[0] * 6)
            elif kind == 3:
                read(3)
                read(struct.unpack('>I', read(4))[0])
            elif kind != 2:
                sys.exit(1)
        if changed and visible:
            picture = io.BytesIO()
            Image.frombuffer('RGB', (width, height), bytes(frame), 'raw', 'BGRX', 0, 1).save(picture, 'JPEG', quality=85)
            send(1, picture.getvalue())
            now = time.monotonic()
            due = max(due + 1 / 60, now)
            time.sleep(max(0, due - now))

# XT scan codes by KeyboardEvent.code. 0x80 marks a key sent with an 0xE0 prefix.
codes = {'Escape':1,'Digit1':2,'Digit2':3,'Digit3':4,'Digit4':5,'Digit5':6,'Digit6':7,'Digit7':8,'Digit8':9,'Digit9':10,'Digit0':11,
    'Minus':12,'Equal':13,'Backspace':14,'Tab':15,'KeyQ':16,'KeyW':17,'KeyE':18,'KeyR':19,'KeyT':20,'KeyY':21,'KeyU':22,'KeyI':23,
    'KeyO':24,'KeyP':25,'BracketLeft':26,'BracketRight':27,'Enter':28,'ControlLeft':29,'KeyA':30,'KeyS':31,'KeyD':32,'KeyF':33,
    'KeyG':34,'KeyH':35,'KeyJ':36,'KeyK':37,'KeyL':38,'Semicolon':39,'Quote':40,'Backquote':41,'ShiftLeft':42,'Backslash':43,
    'KeyZ':44,'KeyX':45,'KeyC':46,'KeyV':47,'KeyB':48,'KeyN':49,'KeyM':50,'Comma':51,'Period':52,'Slash':53,'ShiftRight':54,
    'NumpadMultiply':55,'AltLeft':56,'Space':57,'CapsLock':58,'F1':59,'F2':60,'F3':61,'F4':62,'F5':63,'F6':64,'F7':65,'F8':66,
    'F9':67,'F10':68,'NumLock':69,'ScrollLock':70,'Numpad7':71,'Numpad8':72,'Numpad9':73,'NumpadSubtract':74,'Numpad4':75,
    'Numpad5':76,'Numpad6':77,'NumpadAdd':78,'Numpad1':79,'Numpad2':80,'Numpad3':81,'Numpad0':82,'NumpadDecimal':83,
    'IntlBackslash':86,'F11':87,'F12':88,'NumpadEnter':0x9c,'ControlRight':0x9d,'NumpadDivide':0xb5,'PrintScreen':0xb7,
    'AltRight':0xb8,'Home':0xc7,'ArrowUp':0xc8,'PageUp':0xc9,'ArrowLeft':0xcb,'ArrowRight':0xcd,'End':0xcf,'ArrowDown':0xd0,
    'PageDown':0xd1,'Insert':0xd2,'Delete':0xd3,'MetaLeft':0xdb,'MetaRight':0xdc,'ContextMenu':0xdd}
digits = ['Digit' + c for c in '1234567890']
punctuation = ['Minus','Equal','BracketLeft','BracketRight','Backslash','Semicolon','Quote','Backquote','Comma','Period','Slash']
shifted = dict(zip('!@#$%^&*()_+{}|:"~<>?', digits + punctuation))
plain = dict(zip("-=[]\\;'" + chr(96) + ",./ \t\n", punctuation + ['Space', 'Tab', 'Enter']))
held = set()
buttons = 0
pointer = (0, 0)

def key(code, down):
    scan = codes.get(code)
    if scan is not None:
        write(struct.pack('>BBHII', 255, 0, int(down), 0, scan))
        (held.add if down else held.discard)(code)

def move(x, y, mask):
    global pointer
    pointer = (max(0, min(width - 1, int(x))), max(0, min(height - 1, int(y))))
    write(struct.pack('>BBHH', 5, mask, *pointer))

def type_text(text):
    for char in text.replace('\r\n', '\n').replace('\r', '\n'):
        if 'a' <= char.lower() <= 'z':
            code, shift = 'Key' + char.upper(), char.isupper()
        elif '0' <= char <= '9':
            code, shift = 'Digit' + char, False
        elif char in shifted:
            code, shift = shifted[char], True
        elif char in plain:
            code, shift = plain[char], False
        else:
            continue
        if shift:
            key('ShiftLeft', True)
        key(code, True)
        key(code, False)
        if shift:
            key('ShiftLeft', False)

def stream(on):
    global visible, fresh
    with state:
        fresh = fresh or (on and not visible)
        visible = on
        state.notify()

def commands():
    global buttons
    for raw in sys.stdin.buffer:
        m = json.loads(raw)
        t = m['type']
        try:
            if t == 'stream':
                stream(m['visible'])
            elif t == 'pointer':
                b = m['buttons']
                buttons = (b & 1) | (b & 4) >> 1 | (b & 2) << 1
                move(m['x'], m['y'], buttons)
            elif t == 'wheel':
                for axis, low, high in [('deltaY', 8, 16), ('deltaX', 32, 64)]:
                    delta = m[axis]
                    if delta:
                        for _ in range(min(12, 1 + int(abs(delta) // 120))):
                            move(*pointer, buttons | (high if delta > 0 else low))
                            move(*pointer, buttons)
            elif t == 'key':
                key(m['code'], m['down'])
            elif t in ('text', 'paste'):
                type_text(m['text'])
            elif t == 'releaseKeys':
                for code in list(held):
                    key(code, False)
                buttons = 0
                move(*pointer, 0)
            elif t == 'stop':
                monitor('system_powerdown')
            elif t not in ('resize', 'sync'):
                raise ValueError('not available on this desktop')
            if 'request' in m:
                reply('done', request=m['request'], ok=True)
        except Exception as error:
            if 'request' in m:
                reply('done', request=m['request'], ok=False)
            reply('error', **({'transfer': m['transfer']} if 'transfer' in m else {}), message=t + ': ' + str(error)[:200])
    qemu.terminate()

# SystemExit or an exception only ends its own thread, so stop the machine instead of freezing it.
def worker(target):
    def run():
        try:
            target()
        except BaseException as error:
            if qemu.poll() is None:
                try:
                    reply('log', text='Desktop bridge stopped: ' + type(error).__name__)
                finally:
                    terminate()
    return run

threading.Thread(target=worker(commands), daemon=True).start()
threading.Thread(target=worker(updates), daemon=True).start()
reply('ready')
qemu.wait()
terminate()
os._exit(0)
`;
