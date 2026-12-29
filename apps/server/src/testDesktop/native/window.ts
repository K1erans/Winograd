export const sharingWindow = String.raw`window.title('Winograd · Sharing desktop')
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
if sys.platform=='darwin':
    for panel in AppKit.NSApplication.sharedApplication().windows():
        panel.setCollectionBehavior_(AppKit.NSWindowCollectionBehaviorCanJoinAllSpaces |
            AppKit.NSWindowCollectionBehaviorFullScreenAuxiliary)
        panel.setLevel_(AppKit.NSFloatingWindowLevel)

events=queue.Queue(512)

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
        send(3,capture_path)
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
