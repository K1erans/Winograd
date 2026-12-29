import { rfb } from "../runtime/rfb.ts";
import { characters } from "./input.ts";
import { sharingWindow } from "./window.ts";

export const vncStream = String.raw`
# Keep one authenticated session across visibility changes. An incremental
# request may be waiting indefinitely when a viewer comes back.
class Capture:
    def __init__(self):
        global active
        self.started=time.monotonic()
        self.frame=None
        self.failed=False
        self.fresh=False
        with state:
            active=self
            request(False)
    def take(self):
        with state:
            result,self.frame=self.frame,None
            return result
    def stop(self):
        global active
        with state:
            active=None

state=threading.Lock()
active=None
def request(incremental):
    write(struct.pack('>BBHHHH',3,int(incremental),0,0,width,height))

# A pre-pause incremental reply can arrive after the new full request.
# Count covered pixels only once, even for overlapping rectangles.
def complete(rectangles):
    if (0,0,width,height) in rectangles:
        return True
    rows=[0]*height
    for x,y,w,h in rectangles:
        mask=((1<<w)-1)<<x
        for line in range(y,y+h):
            rows[line]|=mask
    full=(1<<width)-1
    return all(row==full for row in rows)

def next_update():
    rectangles=[]
    changed=read_update(rectangles=rectangles)
    with state:
        if not active:
            return None
        if not changed or (not active.fresh and not complete(rectangles)):
            request(active.fresh)
            return None
        active.fresh=True
        return active
`;

export const vncDesktop = String.raw`
import ctypes, ctypes.util, io, json, os, queue, socket, stat, struct, sys, threading, time, tkinter as tk
from PIL import Image

windows=False
capture_path=b'vnc'
number=int(os.environ['T3CODE_VNC_DISPLAY'])
password=os.environ.get('T3CODE_VNC_PASSWORD_FILE',os.path.expanduser('~/.config/t3os/vncpasswd'))

def unavailable(detail):
    if len(sys.argv)==1:
        print(json.dumps(dict(display='',detail=detail)))
        sys.exit(0)
    sys.exit(1)

# Pin both the approval surface and the RFB endpoint to one user-owned Xvnc.
with socket.socket(socket.AF_UNIX) as x:
    x.connect('/tmp/.X11-unix/X%d'%number)
    pid,uid,_=struct.unpack('3i',x.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
proc='/proc/%d/'%pid
if uid!=os.getuid() or os.path.basename(os.readlink(proc+'exe')) not in ('Xvnc','Xtigervnc'):
    unavailable('Select a dedicated Xvnc display owned by this account.')

with open(proc+'cmdline','rb') as cmd:
    args=cmd.read().split(b'\0')
port=5900+number
for i,arg in enumerate(args):
    option,sep,value=arg.lower().partition(b'=')
    if option.lstrip(b'-')==b'rfbport':
        port=int(value if sep else args[i+1])
if not 1024<=port<=65535:
    unavailable('Check the Xvnc listening port.')

def owns_connection(sock):
    local='0100007F:%04X'%port
    remote='0100007F:%04X'%sock.getsockname()[1]
    inode=None
    for suffix,prefix in [('', ''),('6','0000000000000000FFFF0000')]:
        try:
            with open('/proc/net/tcp'+suffix) as table:
                inode=next((row[9] for row in map(str.split,table)
                    if row[1:4]==[prefix+local,prefix+remote,'01']),None)
        except FileNotFoundError:
            continue
        if inode:
            break
    if inode:
        for fd in os.listdir(proc+'fd'):
            try:
                if os.readlink(proc+'fd/'+fd)=='socket:[%s]'%inode:
                    return True
            except FileNotFoundError:
                pass
    return False

library=ctypes.util.find_library('vncserver')
if not library:
    unavailable('Install LibVNCServer on the Xvnc host.')
auth=ctypes.CDLL(library)
auth.rfbDecryptPasswdFromFile.argtypes=[ctypes.c_char_p]
auth.rfbDecryptPasswdFromFile.restype=ctypes.c_void_p
auth.rfbEncryptBytes.argtypes=[ctypes.c_void_p,ctypes.c_void_p]
auth.rfbEncryptBytes.restype=None
fd=os.open(password,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
info=os.fstat(fd)
if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077 or info.st_size not in (8,16):
    unavailable('Use a private TigerVNC password file owned by this account.')

root=tk.Tk()
root.withdraw()
def screen():
    return (pid,root.winfo_screenwidth(),root.winfo_screenheight())
target=screen()
_,width,height=target
display='Xvnc :%d (%d × %d) · PID %d'%(number,width,height,pid)
if not 0<width*height<=16777216:
    unavailable('Reduce the Xvnc display size.')
if len(sys.argv)==1:
    print(json.dumps(dict(display=display,detail='')))
    sys.exit(0)
if sys.argv[1]!=display:
    sys.exit(1)

vnc=socket.create_connection(('127.0.0.1',port),timeout=4)
${rfb}
version=b'RFB 003.008\n'
if read(12)!=version or not owns_connection(vnc):
    sys.exit(1)
write(version)
if 2 not in read(read(1)[0]):
    sys.exit(1)
write(b'\x02')
challenge=ctypes.create_string_buffer(read(16),16)
secret=auth.rfbDecryptPasswdFromFile(os.fsencode('/proc/self/fd/%d'%fd))
os.close(fd)
if not secret:
    sys.exit(1)
auth.rfbEncryptBytes(challenge,secret)
ctypes.memset(secret,0,8)
write(challenge.raw)
if read(4)!=bytes(4):
    sys.exit(1)
write(b'\x01')
if struct.unpack('>HH',read(4))!=(width,height):
    sys.exit(1)
read(16)
size=struct.unpack('>I',read(4))[0]
if size>65536:
    sys.exit(1)
read(size)
write(struct.pack('>BxxxBBBBHHHBBBxxx',0,32,24,0,1,255,255,255,16,8,0))
write(struct.pack('>BxH2i',2,2,0,-223))
vnc.settimeout(None)
frame=bytearray(width*height*4)

${characters}
symbols={code:ord(char) for code,char in characters.items()}
symbols.update(Space=32,Backspace=0xff08,Tab=0xff09,Enter=0xff0d,NumpadEnter=0xff8d,Escape=0xff1b,
    Home=0xff50,ArrowLeft=0xff51,ArrowUp=0xff52,ArrowRight=0xff53,ArrowDown=0xff54,PageUp=0xff55,
    PageDown=0xff56,End=0xff57,Insert=0xff63,Delete=0xffff,ShiftLeft=0xffe1,ShiftRight=0xffe2,
    ControlLeft=0xffe3,ControlRight=0xffe4,CapsLock=0xffe5,AltLeft=0xffe9,AltRight=0xffea,
    MetaLeft=0xffeb,MetaRight=0xffec,NumLock=0xff7f,PrintScreen=0xff61,Pause=0xff13,ScrollLock=0xff14)
symbols.update({'F%d'%i:0xffbd+i for i in range(1,25)})
held=set()
buttons=0
pointer=(0,0)
def stroke(symbol,down):
    write(struct.pack('>BBHI',4,int(down),0,symbol))
def key(code,down):
    if code in symbols:
        stroke(symbols[code],down)
        (held.add if down else held.discard)(code)
def type_text(text):
    for c in text.replace('\r\n','\n'):
        symbol={'\r':0xff0d,'\n':0xff0d,'\t':0xff09}.get(c,ord(c) if ord(c)<256 else 0x1000000|ord(c))
        stroke(symbol,True)
        stroke(symbol,False)
def release():
    if held or buttons:
        dispatch(dict(type='releaseKeys'))

def send(tag,data):
    sys.stdout.buffer.write(struct.pack('>BI',tag,len(data))+data)
    sys.stdout.buffer.flush()

${vncStream}
def updates():
    try:
        while True:
            current=next_update()
            if current:
                picture=jpeg()
                time.sleep(1/30)
                with state:
                    if active is current:
                        if picture:
                            current.frame=picture
                        request(True)
    finally:
        closed.set()

window=root
window.overrideredirect(True)
window.deiconify()
closed=threading.Event()
threading.Thread(target=updates,daemon=True).start()
${sharingWindow}
`;
