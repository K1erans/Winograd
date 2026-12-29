// Common RFB transport for the private QEMU socket and authenticated Xvnc.
export const rfb = String.raw`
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

def read_update(resize=None, rectangles=None):
    changed = False
    while True:
        kind = read(1)[0]
        if kind == 0:
            read(1)
            for _ in range(struct.unpack('>H', read(2))[0]):
                x, y, w, h, encoding = struct.unpack('>HHHHi', read(12))
                if encoding == 0:
                    if not w or not h or x+w > width or y+h > height:
                        raise ValueError('Invalid VNC rectangle')
                    data = read(w * h * 4)
                    row = width * 4
                    for line in range(h):
                        start = (y + line) * row + x * 4
                        frame[start:start + w * 4] = data[line * w * 4:(line + 1) * w * 4]
                    if rectangles is not None:
                        rectangles.append((x,y,w,h))
                    changed = True
                elif encoding == -223 and resize:
                    resize(w,h)
                    return False
                elif encoding != -258 or not resize:
                    raise ValueError('Unexpected VNC encoding')
            break
        elif kind == 1:
            read(3)
            read(struct.unpack('>H', read(2))[0] * 6)
        elif kind == 3:
            read(3)
            size = struct.unpack('>I', read(4))[0]
            if size > 8388608:
                raise ValueError('Oversized clipboard')
            read(size)
        elif kind != 2:
            raise ValueError('Unsupported VNC message')
    return changed

def jpeg():
    image = Image.frombuffer('RGB', (width, height), bytes(frame), 'raw', 'BGRX', 0, 1)
    for quality in (85, 60, 35, 15):
        picture = io.BytesIO()
        image.save(picture, 'JPEG', quality=quality)
        if picture.tell() <= 8388608:
            return picture.getvalue()
    raise ValueError('Frame too large')

def move(x, y, mask):
    global pointer
    pointer = (max(0, min(width - 1, int(x))), max(0, min(height - 1, int(y))))
    write(struct.pack('>BBHH', 5, mask, *pointer))

def dispatch(m):
    global buttons
    t = m['type']
    if t == 'pointer':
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
    else:
        raise ValueError('not available on this desktop')
`;
