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
import ctypes, mmap, socket, struct, time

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
US=b'xkb_keymap { xkb_keycodes { include "evdev+aliases(qwerty)" }; xkb_types { include "complete" }; xkb_compatibility { include "complete" }; xkb_symbols { include "pc+us+inet(evdev)" }; };\0'

class Wayland:
    def __init__(self, connector):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(1)
        self.fds=[]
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
        # wl_keyboard.release needs wl_seat 3.
        self.seat_version=min(3,globals['wl_seat'][0][1]) if 'wl_seat' in globals else 1
        self.capabilities=0
        bind('wl_seat',self.seat_version,SEAT)
        bind('zwp_virtual_keyboard_manager_v1',1,KEYS)
        bind('zwlr_virtual_pointer_manager_v1',2,MOUSE)
        count=len(globals.get('wl_output',[]))
        for index in range(count):
            bind('wl_output',4,6+index,index)
        self.output = None
        transformed=set()
        for obj, op, data in self.sync(6+count):
            if obj==SEAT and op==0:
                self.capabilities,=struct.unpack('=I',data)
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
        # File descriptors arrive with whichever bytes carried them. Queue them
        # in order so the event that owns one can take it.
        # A truncated message is still read to its end so the stream stays aligned.
        truncated=False
        def read(n):
            nonlocal truncated
            result=b''
            while len(result)<n:
                block,rights,flags,_=self.sock.recvmsg(n-len(result),socket.CMSG_SPACE(28*4))
                for level,kind,data in rights:
                    if level==socket.SOL_SOCKET and kind==socket.SCM_RIGHTS:
                        self.fds+=struct.unpack('=%di'%(len(data)//4),data[:len(data)//4*4])
                truncated|=bool(flags&socket.MSG_CTRUNC)
                if not block:
                    raise EOFError()
                result+=block
            return result
        obj, op, size=struct.unpack('=IHH',read(8))
        if size<8 or (obj==DISPLAY and op==0):
            raise RuntimeError('Compositor refused access')
        data=read(size-8)
        if truncated:
            raise RuntimeError('Wayland file descriptors truncated')
        return obj, op, data

    def sync(self, callback):
        self.request(DISPLAY,0,words(callback))
        while True:
            obj,op,data=self.receive()
            if obj==DISPLAY and op==1 and data==words(callback):
                return
            yield obj,op,data

    def keymap(self):
        # Physical codes type the host layout's characters with the seat's keymap.
        # The lookup borrows the next two object numbers and frees them again.
        self.group=0
        if self.seat_version<3 or not self.capabilities&2:
            return US
        keys=self.keyboard
        keymap=None
        try:
            self.request(SEAT,1,words(keys))
            try:
                for obj, op, data in self.sync(keys+1):
                    if obj==keys and op==4:
                        self.group=struct.unpack('=5I',data)[4]
                    if obj==keys and op==0 and self.fds:
                        fd=self.fds.pop(0)
                        try:
                            kind,size=struct.unpack('=2I',data)
                            if keymap is None and kind==1 and 0<size<=1<<20:
                                with mmap.mmap(fd,size,mmap.MAP_PRIVATE,mmap.PROT_READ) as view:
                                    keymap=view[:size].rstrip(b'\0')+b'\0'
                        except Exception:
                            pass
                        finally:
                            os.close(fd)
            finally:
                self.request(keys,0)
        except Exception:
            return US
        finally:
            while self.fds:
                os.close(self.fds.pop())
        return keymap if keymap and b'xkb_symbols' in keymap else US

    def xkb(self, keymap):
        # The host keymap decides what held keys mean (AltGr is Level3 on gb or de,
        # CapsLock locks), so libxkbcommon tracks the state the modifiers carry.
        if keymap==US:
            return None
        try:
            lib=ctypes.CDLL('libxkbcommon.so.0')
        except OSError:
            return None
        lib.xkb_context_new.restype=lib.xkb_keymap_new_from_string.restype=lib.xkb_state_new.restype=ctypes.c_void_p
        lib.xkb_keymap_new_from_string.argtypes=[ctypes.c_void_p,ctypes.c_char_p,ctypes.c_int,ctypes.c_int]
        lib.xkb_state_new.argtypes=lib.xkb_keymap_unref.argtypes=lib.xkb_context_unref.argtypes=[ctypes.c_void_p]
        lib.xkb_state_update_key.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_int]
        lib.xkb_state_update_mask.argtypes=[ctypes.c_void_p]+[ctypes.c_uint]*6
        lib.xkb_state_serialize_mods.argtypes=lib.xkb_state_serialize_layout.argtypes=[ctypes.c_void_p,ctypes.c_int]
        context=lib.xkb_context_new(0)
        if not context:
            return None
        parsed=lib.xkb_keymap_new_from_string(context,keymap,1,0)
        state=lib.xkb_state_new(parsed) if parsed else None
        if parsed:
            lib.xkb_keymap_unref(parsed)
        lib.xkb_context_unref(context)
        if not state:
            return None
        lib.xkb_state_update_mask(state,0,0,0,0,0,self.group)
        # Depressed, latched and locked modifiers, then the effective layout.
        def update(code=None, down=False):
            if code is not None:
                lib.xkb_state_update_key(state,code+8,int(down))
            return tuple(lib.xkb_state_serialize_mods(state,kind) for kind in (1,2,4))+(lib.xkb_state_serialize_layout(state,0x80),)
        return update

    def connect_input(self):
        keymap=self.keymap()
        self.state=self.xkb(keymap)
        self.request(KEYS,0,words(SEAT,self.keyboard))
        self.request(MOUSE,2,words(SEAT,self.output,self.pointer))
        fd=os.memfd_create('winograd-keyboard')
        try:
            os.write(fd,keymap)
            self.request(self.keyboard,0,words(1,len(keymap)),fd)
        finally:
            os.close(fd)
        self.mods=(0,0,0,0)
        if self.state:
            self.mods=self.state()
            if self.mods!=(0,0,0,0):
                self.request(self.keyboard,2,words(*self.mods))
        list(self.sync(self.pointer+1))
        while self.fds:
            os.close(self.fds.pop())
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
        if self.state:
            mods=self.state(code,down)
            if mods!=self.mods:
                self.mods=mods
                self.request(self.keyboard,2,words(*mods))
        elif code in modifiers:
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
