// wlr-screencopy v2 supplies one shared-memory format and waits for damage.
// Use a separate connection so hiding the last viewer cancels even an idle copy.
export const capture = String.raw`
import mmap

class ScreenCopy(Wayland):
    def __init__(self):
        super().__init__(connector)
        if self.transformed or compositor(self.sock)!=compositor(device.sock):
            raise RuntimeError('Unsupported output')
        self.manager,self.shm,self.frame,self.pool,self.first=range(self.keyboard,self.keyboard+5)
        self.bind('zwlr_screencopy_manager_v1',2,self.manager)
        self.bind('wl_shm',1,self.shm)
        self.jpeg=ctypes.CDLL('libturbojpeg.so.0')
        self.jpeg.tjInitCompress.restype=ctypes.c_void_p
        self.compressor=ctypes.c_void_p(self.jpeg.tjInitCompress())
        if not self.compressor:
            raise RuntimeError('JPEG unavailable')
        self.layout=None
        self.index=0
        self.next=0
        self.pacer=None
        self.pending=False
        self.request(self.manager,0,words(self.frame,1,self.output))
        self.source=GLib.io_add_watch(self.sock.fileno(),GLib.IO_IN|GLib.IO_HUP|GLib.IO_ERR,self.event)
        self.timer=GLib.timeout_add(2000,self.fallback)

    def close(self):
        GLib.source_remove(self.source)
        if self.pacer:
            GLib.source_remove(self.pacer)
        if self.timer:
            GLib.source_remove(self.timer)
        self.sock.close()
        self.jpeg.tjDestroy(self.compressor)

    def fallback(self):
        global direct,retry
        self.close()
        direct=None
        # A reload or mode change fails one copy. Do not stay on grim for it.
        GLib.timeout_add(retry,resume)
        retry=min(retry*2,60000)
        return capture()

    def allocate(self,layout):
        fmt,w,h,stride=layout
        # Little-endian wl_shm ARGB/XRGB and ABGR/XBGR map to TJPF_BGRX/RGBX.
        self.pixel={0:3,1:3,0x34324241:2,0x34324258:2}[fmt]
        size=stride*h
        if not (0<width<=w<=16384 and 0<height<=h<=16384 and
                w*4<=stride<=65536 and size<=67108864 and abs(w*height-h*width)<=w+h):
            raise ValueError('Unsupported screen geometry')
        self.scaled=None
        if (w,h)!=(width,height):
            try:
                self.yuv=ctypes.CDLL('libyuv.so.0')
            except OSError:
                self.yuv=ctypes.CDLL('libyuv.so')
            self.scaled=ctypes.create_string_buffer(width*height*4)
        fd=os.memfd_create('winograd-screen')
        try:
            os.ftruncate(fd,size*2)
            self.pixels=mmap.mmap(fd,size*2)
            self.request(self.shm,0,words(self.pool,size*2),fd)
            for i in range(2):
                self.request(self.pool,0,words(self.first+i,size*i,w,h,stride,fmt))
        finally:
            os.close(fd)
        self.layout=layout

    def compress(self):
        _,w,h,stride=self.layout
        pixels=ctypes.c_ubyte.from_buffer(self.pixels,(1-self.index)*h*stride)
        source=ctypes.byref(pixels)
        if self.scaled is not None:
            if self.yuv.ARGBScale(source,stride,w,h,self.scaled,width*4,width,height,2):
                raise RuntimeError('Scaling failed')
            source,stride=self.scaled,width*4
        dest=ctypes.c_void_p()
        size=ctypes.c_ulong()
        try:
            if self.jpeg.tjCompress2(self.compressor,source,width,stride,height,self.pixel,
                    ctypes.byref(dest),ctypes.byref(size),2,88,2048):
                raise RuntimeError('Encoding failed')
            return ctypes.string_at(dest,size.value)
        finally:
            self.jpeg.tjFree(dest)

    def rearm(self):
        self.pacer=None
        try:
            self.request(self.frame,1)
            self.request(DISPLAY,0,words(self.first+2))
        except Exception:
            return finish()
        return False

    def event(self,fd,condition):
        global presented,retry
        if condition & (GLib.IO_HUP|GLib.IO_ERR):
            return finish()
        try:
            obj,op,data=self.receive()
            if obj==DISPLAY and op==1 and data==words(self.frame):
                self.request(self.manager,0,words(self.frame,1,self.output))
            elif obj==self.frame:
                if op==0:
                    layout=struct.unpack('=4I',data)
                    if not self.layout:
                        self.allocate(layout)
                    if self.layout!=layout:
                        return finish()
                    # Arm the next copy before compressing the completed buffer.
                    self.request(self.frame,2 if self.pending else 0,words(self.first+self.index))
                    if self.pending:
                        if self.timer:
                            GLib.source_remove(self.timer)
                            self.timer=None
                        frame=self.compress()
                        if not check():
                            return False
                        present(b'screencopy',frame)
                        presented=True
                        retry=2000
                elif op==1 and data!=words(0):
                    return self.fallback()
                elif op==2:
                    self.index=1-self.index
                    self.pending=True
                    # Pace the copy requests on high refresh rate displays.
                    # Do not discard a completed buffer. It could be the last change.
                    now=time.monotonic()
                    delay=round((self.next-now)*1000)
                    self.next=max(self.next,now-.004)+1/60
                    if delay>0:
                        self.pacer=GLib.timeout_add(delay,self.rearm)
                    else:
                        self.rearm()
                elif op==3:
                    return self.fallback()
            return True
        except Exception:
            return self.fallback()
`;
