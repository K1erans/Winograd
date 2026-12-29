export const characters = String.raw`characters=dict(Minus='-',Equal='=',BracketLeft='[',BracketRight=']',Semicolon=';',Quote="'",
    Backquote=chr(96),Backslash=chr(92),Comma=',',Period='.',Slash='/',NumpadAdd='+',
    NumpadSubtract='-',NumpadMultiply='*',NumpadDecimal='.',NumpadDivide='/')
for letter in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ':
    characters['Key'+letter]=letter.lower()
for digit in '0123456789':
    characters['Digit'+digit]=characters['Numpad'+digit]=digit`;

export const input = String.raw`
from pynput import keyboard, mouse

keys=keyboard.Controller()
pointer=mouse.Controller()
held={}
buttons=0
special=dict(Enter='enter',NumpadEnter='enter',Space='space',Escape='esc',CapsLock='caps_lock',
    Backspace='backspace',Tab='tab',ArrowLeft='left',ArrowRight='right',ArrowUp='up',ArrowDown='down',
    Delete='delete',Insert='insert',Home='home',End='end',PageUp='page_up',PageDown='page_down',
    PrintScreen='print_screen',ScrollLock='scroll_lock',Pause='pause',NumLock='num_lock')
for dom,key in [('Meta','cmd'),('Shift','shift'),('Control','ctrl'),('Alt','alt')]:
    special[dom+'Left']=key+'_l'
    special[dom+'Right']=key+'_r'
for f in range(1,21):
    special['F'+str(f)]='f'+str(f)
${characters}

def set_buttons(mask):
    global buttons
    for bit,button in [(1,mouse.Button.left),(2,mouse.Button.right),(4,mouse.Button.middle)]:
        if (buttons^mask)&bit:
            (pointer.press if mask&bit else pointer.release)(button)
            buttons^=bit

def release():
    set_buttons(0)
    for code in list(held):
        keys.release(held.pop(code))

def scroll(delta):
    return (1 if delta<0 else -1)*min(12,1+int(abs(delta)//120)) if delta else 0

def dispatch(event):
    kind=event['type']
    if kind=='pointer':
        pointer.position=(max(0,min(width-1,int(event['x']))),max(0,min(height-1,int(event['y']))))
        set_buttons(event['buttons'])
    elif kind=='wheel':
        pointer.scroll(-scroll(event['deltaX']),scroll(event['deltaY']))
    elif kind=='key':
        code=event['code']
        if event['down'] and code not in held:
            key=getattr(keyboard.Key,special[code],None) if code in special else characters.get(code)
            if key is not None:
                keys.press(key)
                held[code]=key
        elif not event['down'] and code in held:
            keys.release(held.pop(code))
    elif kind=='text' and 0<len(event['text'])<=16:
        keys.type(event['text'])
`;
