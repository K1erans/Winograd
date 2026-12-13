// Only a local response can designate an approver. Never put the
// verification code or the list of clients on the command line.
export const dialog = String.raw`
import json, sys, tkinter as tk
from tkinter import ttk

config=json.load(sys.stdin.buffer)
code=config['code']
window=tk.Tk()
window.title('Winograd · Device Desktop')
window.attributes('-topmost',True)
body=ttk.Frame(window,padding=20)
body.pack(fill='both',expand=True)
def finish(**response):
    if response:
        print(json.dumps(response),flush=True)
    window.destroy()

if code:
    ttk.Label(body,text='Allow control of this computer?').pack(anchor='w')
    ttk.Label(body,wraplength=425,text='An approved client can see your screen, use your keyboard and mouse, and change real files whenever your session is available. It can return without asking. Close this window if you did not request access.').pack(anchor='w',pady=10)
    verify=tk.StringVar()
    name=tk.StringVar()
    for label,value in [('Code shown on your other device',verify),('Name this device',name)]:
        ttk.Label(body,text=label).pack(anchor='w')
        ttk.Entry(body,textvariable=value).pack(fill='x',pady=5)
    accept=ttk.Button(body,text='Enable and trust this device',state='disabled',
        command=lambda: finish(action='trust',name=name.get().strip()))
    def update(*_):
        match=verify.get().upper().replace('-','').replace(' ','')==code.replace('-','')
        accept['state']='normal' if match and 0<len(name.get().strip())<=64 else 'disabled'
    for value in [verify,name]:
        value.trace_add('write',update)
    accept.pack(fill='x',pady=8)

if config['grants']:
    ttk.Label(body,wraplength=425,text='Trusted clients · Approvers can grant desktop control to other T3 Connect devices.').pack(anchor='w')
    devices=tk.Listbox(body,width=52,height=min(6,len(config['grants'])),exportselection=False)
    for grant in config['grants']:
        devices.insert(tk.END,grant['code']+'   '+grant['name']+(' (approver)' if grant['approver'] else ''))
    devices.pack(fill='x',pady=6)
    def toggle():
        selection=devices.curselection()
        if selection and config['grants'][selection[0]]['connect']:
            finish(action='toggleApprover',index=selection[0])
    change=ttk.Button(body,text='Make or remove selected approver',state='disabled',command=toggle)
    def selected(*_):
        selection=devices.curselection()
        change['state']='normal' if selection and config['grants'][selection[0]]['connect'] else 'disabled'
    devices.bind('<<ListboxSelect>>',selected)
    change.pack(fill='x')
    def revoke():
        selection=devices.curselection()
        if selection:
            finish(action='revoke',index=selection[0])
    ttk.Button(body,text='Revoke selected client',command=revoke).pack(fill='x')
    ttk.Button(body,text='Turn off and remove all approvals',command=lambda: finish(action='disable')).pack(fill='x',pady=6)
ttk.Button(body,text='Close',command=finish).pack(fill='x')
window.after(120000,finish)
window.mainloop()
`;
