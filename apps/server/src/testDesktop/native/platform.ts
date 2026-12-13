// Keep capture and input pinned to a single active local session. Re-read the
// identity and bounds before sending any picture or dispatching remote input.
export const platform = String.raw`
windows=sys.platform=='win32'
if windows:
    from ctypes import wintypes
    user=ctypes.windll.user32
    kernel=ctypes.windll.kernel32
    user.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    user.OpenInputDesktop.restype=wintypes.HANDLE
    user.GetThreadDesktop.restype=wintypes.HANDLE
    user.GetProcessWindowStation.restype=wintypes.HANDLE
    user.MonitorFromPoint.restype=wintypes.HANDLE
    kernel.WTSGetActiveConsoleSessionId.restype=wintypes.DWORD

    def name(handle):
        data=ctypes.create_unicode_buffer(256)
        if handle and user.GetUserObjectInformationW(wintypes.HANDLE(handle),2,data,ctypes.sizeof(data),None):
            return data.value.casefold()

    def screen():
        session=wintypes.DWORD()
        if (not kernel.ProcessIdToSessionId(os.getpid(),ctypes.byref(session)) or
                session.value!=kernel.WTSGetActiveConsoleSessionId() or
                name(user.GetProcessWindowStation())!='winsta0' or
                name(user.GetThreadDesktop(kernel.GetCurrentThreadId()))!='default' or
                user.GetSystemMetrics(80)!=1):
            return None
        current=user.OpenInputDesktop(0,False,1)
        if not current:
            return None
        try:
            if name(current)!='default':
                return None
        finally:
            user.CloseDesktop(wintypes.HANDLE(current))
        monitor=user.MonitorFromPoint(wintypes.POINT(0,0),0)
        if monitor:
            return monitor,user.GetSystemMetrics(0),user.GetSystemMetrics(1)

    def source():
        return ['-f','lavfi','-i','ddagrab=output_idx=0:draw_mouse=1:framerate=60:dup_frames=0'], 'hwdownload,format=bgra,'
elif sys.platform=='darwin':
    import Quartz as q
    from ApplicationServices import AXIsProcessTrusted
    import AppKit
    if not q.CGPreflightScreenCaptureAccess() or not AXIsProcessTrusted():
        unavailable('Allow Screen Recording and Accessibility for the host in System Settings, then restart Winograd.')

    def screen():
        state=q.CGSessionCopyCurrentDictionary()
        if not state or not state.get(q.kCGSessionOnConsoleKey) or state.get('CGSSessionScreenIsLocked'):
            return None
        status,ids,count=q.CGGetOnlineDisplayList(2,None,None)
        if status or count!=1 or not q.CGDisplayIsActive(ids[0]) or q.CGDisplayIsAsleep(ids[0]):
            return None
        if not q.CGPreflightScreenCaptureAccess() or not AXIsProcessTrusted():
            return None
        size=q.CGDisplayBounds(ids[0]).size
        return ids[0],int(size.width),int(size.height)

    def source():
        return ['-f','avfoundation','-framerate','60','-capture_cursor','1','-i','Capture screen 0:none'], ''
else:
    unavailable('This host does not support Device Desktop.')
`;
