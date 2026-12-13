import { input } from "./input.ts";
import { platform } from "./platform.ts";

export const desktop = String.raw`
import ctypes, json, os, queue, shutil, struct, subprocess, sys, threading, time

def unavailable(reason):
    if len(sys.argv)==1:
        print(json.dumps(dict(display='',detail=reason)))
        sys.exit(0)
    sys.exit(1)

${platform}

target=screen()
if not target:
    unavailable('Use one active display and unlock the local host session.')
identity,width,height=target
display='Display %s (%d × %d)'%(identity,width,height)
if len(sys.argv)>1 and sys.argv[1]!=display:
    unavailable('The selected display changed.')
if not shutil.which('ffmpeg'):
    unavailable('Install FFmpeg on the host to capture this display.')

import tkinter as tk
${input}

if len(sys.argv)==1:
    print(json.dumps(dict(display=display,detail='')))
    sys.exit(0)

def send(tag,data):
    sys.stdout.buffer.write(struct.pack('>BI',tag,len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()

class Capture:
    def __init__(self):
        args,filters=source()
        self.child=subprocess.Popen(['ffmpeg','-nostdin','-loglevel','error','-filter_threads','2',
            *args,'-an','-vf',filters+'scale=%d:%d:flags=fast_bilinear'%(width,height),
            '-c:v','mjpeg','-threads','2','-q:v','3','-fps_mode','passthrough','-flush_packets','1',
            '-f','mpjpeg','pipe:1'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW if windows else 0)
        self.started=time.monotonic()
        self.frame=None
        self.lock=threading.Lock()
        self.failed=False
        threading.Thread(target=self.read,daemon=True).start()

    def read(self):
        stream=self.child.stdout
        try:
            while stream.readline(128)==b'--ffmpeg\r\n':
                if stream.readline(128).lower()!=b'content-type: image/jpeg\r\n':
                    break
                field,_,value=stream.readline(128).partition(b':')
                if field.lower()!=b'content-length' or not value.strip().isdigit():
                    break
                size=int(value)
                if not 0<size<=8388608 or stream.readline(128)!=b'\r\n':
                    break
                frame=stream.read(size)
                if len(frame)!=size or stream.read(2)!=b'\r\n':
                    break
                with self.lock:
                    self.frame=frame
        finally:
            self.failed=True

    def take(self):
        with self.lock:
            frame,self.frame=self.frame,None
            return frame

    def stop(self):
        self.child.terminate()
        try:
            self.child.wait(timeout=.5)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait()

window=tk.Tk()
window.title('Winograd · Sharing desktop')
window.overrideredirect(True)
window.attributes('-topmost',True)
window.configure(bg='#a81823')
def disconnect(*_):
    window.quit()
    send(0,b'disconnect')

button=tk.Label(window,text='Winograd   •   Sharing this desktop     |     Disconnect',fg='white',
    bg='#a81823',padx=18,pady=10,cursor='hand2')
button.pack()
button.bind('<Button-1>',disconnect)
window.protocol('WM_DELETE_WINDOW',disconnect)
window.update_idletasks()
window.geometry('+%d+%d'%(max(0,(window.winfo_screenwidth()-window.winfo_reqwidth())//2),0 if windows else 32))
window.update()
if not windows:
    for panel in AppKit.NSApplication.sharedApplication().windows():
        panel.setCollectionBehavior_(AppKit.NSWindowCollectionBehaviorCanJoinAllSpaces |
            AppKit.NSWindowCollectionBehaviorFullScreenAuxiliary)
        panel.setLevel_(AppKit.NSFloatingWindowLevel)

events=queue.Queue(512)
closed=threading.Event()
def receive():
    pending=b''
    try:
        while True:
            chunk=os.read(0,4096)
            if not chunk:
                break
            pending+=chunk
            while b'\n' in pending:
                line,pending=pending.split(b'\n',1)
                events.put_nowait(json.loads(line))
            if len(pending)>65536:
                break
    finally:
        closed.set()

capture=last=None
presented=False
checked=0
def check():
    return window.winfo_viewable() and screen()==target

def tick():
    global capture,last,presented,checked
    try:
        if closed.is_set():
            return window.quit()
        now=time.monotonic()
        frame=None
        if capture:
            if capture.failed or (not presented and now-capture.started>6):
                return window.quit()
            frame=capture.take()
        if frame or not events.empty() or now-checked>.2:
            if not check():
                return window.quit()
            checked=now
        if frame and frame!=last:
            send(1,frame)
            last=frame
            presented=True
        for _ in range(16):
            try:
                event=events.get_nowait()
            except queue.Empty:
                break
            if event['type']=='visible':
                if event['enabled'] and not capture:
                    capture=Capture()
                elif not event['enabled'] and capture:
                    release()
                    capture.stop()
                    capture=last=None
                    presented=False
            elif event['type']=='releaseKeys':
                release()
            elif capture and presented:
                dispatch(event)
                if event['type']=='text':
                    break
        window.after(4 if capture else 20,tick)
    except Exception:
        window.quit()

try:
    if check():
        threading.Thread(target=receive,daemon=True).start()
        if windows:
            ctypes.windll.winmm.timeBeginPeriod(1)
        send(0,b'ready')
        send(3,b'ddagrab' if windows else b'avfoundation')
        window.after(0,tick)
        window.mainloop()
finally:
    if capture:
        capture.stop()
    if windows:
        ctypes.windll.winmm.timeEndPeriod(1)
    release()
    window.destroy()
`;
