import { sharingWindow } from "./window.ts";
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
closed=threading.Event()
capture_path=b'ddagrab' if windows else b'avfoundation'
${sharingWindow}
`;
