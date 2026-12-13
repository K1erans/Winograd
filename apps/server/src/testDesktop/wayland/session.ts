export const sessionGuard = String.raw`
def unavailable(reason):
    if len(sys.argv)==1:
        print(json.dumps(dict(display='',detail=reason)))
    sys.exit(1 if len(sys.argv)>1 else 0)

def login(path,iface,method,arg):
    response = bus.call_sync('org.freedesktop.login1',path,iface,method,
        GLib.Variant('(s)',(arg,)),None,Gio.DBusCallFlags.NONE,500,None)
    return response.unpack()[0]

try:
    bus=Gio.bus_get_sync(Gio.BusType.SYSTEM,None)
    session=login('/org/freedesktop/login1','org.freedesktop.login1.Manager','GetSession',
        os.environ.get('XDG_SESSION_ID','auto'))
except Exception:
    unavailable('Sign in to a Wayland desktop on the host.')

def local_unlocked():
    state=login(session,'org.freedesktop.DBus.Properties','GetAll','org.freedesktop.login1.Session')
    return (state['Active'] and not state['Remote'] and not state['LockedHint']
            and state['Type']=='wayland' and state['User'][0]==os.getuid())

def send(tag,data):
    sys.stdout.buffer.write(struct.pack('>BI',tag,len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
`;
