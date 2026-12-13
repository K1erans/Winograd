export const keyCodes = String.raw`# Linux evdev indices for DOM physical codes. Key repeats belong to the seat.
codes={}
for start,row in [
    (1,'Escape Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace Tab'),
    (16,'KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Enter ControlLeft'),
    (30,'KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Backquote ShiftLeft Backslash'),
    (44,'KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash ShiftRight NumpadMultiply AltLeft Space CapsLock'),
    (59,'F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 NumLock ScrollLock Numpad7 Numpad8 Numpad9 NumpadSubtract'),
    (75,'Numpad4 Numpad5 Numpad6 NumpadAdd Numpad1 Numpad2 Numpad3 Numpad0 NumpadDecimal'),
    (86,'IntlBackslash F11 F12'), (96,'NumpadEnter ControlRight NumpadDivide PrintScreen AltRight'),
    (102,'Home ArrowUp PageUp ArrowLeft ArrowRight End ArrowDown PageDown Insert Delete'),
    (125,'MetaLeft MetaRight ContextMenu')]:
    codes.update((key,i) for i,key in enumerate(row.split(),start))
modifiers={42:1,54:1,29:4,97:4,56:8,100:8,125:64,126:64}
`;

// The Wayland keyboard requires a keymap file descriptor (SCM_RIGHTS). Keep the
// virtual seat on its own socket so stopping this helper drops both devices.
export const seat = String.raw`
import socket, struct, time

def words(*values):
    return struct.pack('=' + 'I'*len(values), *(v & 0xffffffff for v in values))

def string(value):
    data = value.encode() + b'\0'
    return words(len(data)) + data + b'\0'*(-len(data)%4)

def name(data):
    size, = struct.unpack_from('=I', data)
    return data[4:3+size].decode()

# Client object numbers on this private connection, in allocation order.
DISPLAY, REGISTRY, SEAT, KEYS, MOUSE = range(1,6)

class Wayland:
    def __init__(self, connector):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(1)
        self.sock.connect(os.path.join(os.environ['XDG_RUNTIME_DIR'],os.environ['WAYLAND_DISPLAY']))
        self.request(DISPLAY,1,words(REGISTRY))
        globals = {}
        for obj, op, data in self.sync(3):
            if obj==REGISTRY and op==0:
                globals.setdefault(name(data[4:]),[]).append((struct.unpack_from('=I',data)[0],struct.unpack('=I',data[-4:])[0]))
        def bind(interface, version, obj, entry=0):
            if interface not in globals or globals[interface][entry][1]<version:
                raise RuntimeError('Missing Wayland interface '+interface)
            self.request(REGISTRY,0,words(globals[interface][entry][0])+string(interface)+words(version,obj))
        self.bind=bind
        bind('wl_seat',1,SEAT)
        bind('zwp_virtual_keyboard_manager_v1',1,KEYS)
        bind('zwlr_virtual_pointer_manager_v1',2,MOUSE)
        count=len(globals.get('wl_output',[]))
        for index in range(count):
            bind('wl_output',4,6+index,index)
        self.output = None
        transformed=set()
        for obj, op, data in self.sync(6+count):
            if 6<=obj<6+count and op==0 and data[-4:]!=words(0):
                transformed.add(obj)
            if 6<=obj<6+count and op==4 and name(data)==connector:
                self.output=obj
        if self.output is None or 'zwlr_screencopy_manager_v1' not in globals:
            raise RuntimeError('Output capture unavailable')
        self.transformed=self.output in transformed
        self.keyboard=6+count
        self.pointer=self.keyboard+1

    def request(self, obj, op, data=b'', fd=None):
        rights=[] if fd is None else [(socket.SOL_SOCKET, socket.SCM_RIGHTS, words(fd))]
        packet=words(obj,(8+len(data))<<16|op)+data
        if self.sock.sendmsg([packet],rights)!=len(packet):
            raise RuntimeError('Wayland connection interrupted')

    def receive(self):
        def read(n):
            result=b''
            while len(result)<n:
                block=self.sock.recv(n-len(result))
                if not block:
                    raise EOFError()
                result+=block
            return result
        obj, op, size=struct.unpack('=IHH',read(8))
        if size<8 or (obj==DISPLAY and op==0):
            raise RuntimeError('Compositor refused access')
        return obj, op, read(size-8)

    def sync(self, callback):
        self.request(DISPLAY,0,words(callback))
        while True:
            obj,op,data=self.receive()
            if obj==DISPLAY and op==1 and data==words(callback):
                return
            yield obj,op,data

    def connect_input(self):
        self.request(KEYS,0,words(SEAT,self.keyboard))
        self.request(MOUSE,2,words(SEAT,self.output,self.pointer))
        keymap=b'xkb_keymap { xkb_keycodes { include "evdev+aliases(qwerty)" }; xkb_types { include "complete" }; xkb_compatibility { include "complete" }; xkb_symbols { include "pc+us+inet(evdev)" }; };\0'
        fd=os.memfd_create('winograd-keyboard')
        try:
            os.write(fd,keymap)
            self.request(self.keyboard,0,words(1,len(keymap)),fd)
        finally:
            os.close(fd)
        list(self.sync(self.pointer+1))
        self.down=set()
        self.buttons=0

    def button(self, now, mask):
        for bit, button in [(1,272),(2,273),(4,274),(8,275),(16,276)]:
            if (mask^self.buttons)&bit:
                self.request(self.pointer,2,words(now,button,bool(mask&bit)))
        self.buttons=mask
        self.request(self.pointer,4)

    def key(self, now, code, down):
        if code is None or down==(code in self.down):
            return
        (self.down.add if down else self.down.remove)(code)
        self.request(self.keyboard,1,words(now,code,down))
        if code in modifiers:
            mask=0
            for key in self.down:
                mask|=modifiers.get(key,0)
            self.request(self.keyboard,2,words(mask,0,0,0))

    def input(self, event, width, height):
        now=int(time.monotonic()*1000)
        kind=event['type']
        if kind=='releaseKeys':
            self.button(now,0)
            for key in list(self.down):
                self.key(now,key,False)
        elif kind=='pointer':
            x=max(0,min(width-1,int(event['x'])))
            y=max(0,min(height-1,int(event['y'])))
            self.request(self.pointer,1,words(now,x,y,width,height))
            self.button(now,event['buttons'])
        elif kind=='wheel':
            for axis, field in enumerate(['deltaY','deltaX']):
                distance=event[field]
                if distance:
                    self.request(self.pointer,3,words(now,axis,int(max(-500,min(500,distance))*256)))
            self.request(self.pointer,4)
        elif kind=='key':
            self.key(now,codes.get(event['code']),event['down'])
        elif kind=='text' and 0<len(event['text'])<=16:
            subprocess.run(['wtype','-'],input=event['text'].encode(),timeout=0.5,check=True)

${keyCodes}
`;
