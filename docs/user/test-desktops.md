# Use a remote desktop

Open a project thread, open the right panel and choose **Desktop**. You can also search the command palette for **Open desktop**. You can use the rest of Winograd while a desktop runs or leave desktop support unset.

**Virtual Desktop** opens by default. Use it to test apps in isolation. Choose **Device Desktop** only if you want to see and control the existing screen of the selected computer. You can leave a virtual desktop running while you switch. Neither mode is required for everyday Winograd use.

Use **Choose device** in Device Desktop to switch between connected computers. In Virtual Desktop, **Choose desktop** lists existing desktops by host, including stopped ones. Choose **Open** to view a running desktop or see the controls for a stopped one. To start from a different project or worktree, select **Choose workspace** on its host. Older hosts may need an update to list desktops across projects.

## Get setup help

If the host screen is unavailable or a virtual desktop needs setup, choose **Set up with agent**. This opens a new chat draft on the selected computer when you can start chats there. Review the machine, agent and request before sending. The request asks the agent to check dependencies and ask before making changes. Screen permissions, client approval and restarts stay with you. Return to the Desktop panel after setup and choose **Check again** for Device Desktop or **Set up** for Virtual Desktop.

## Control the host computer

Device Desktop starts off. It shares your real session, including open apps, notifications and any sensitive information on screen. People at the computer can see your actions. A trusted client can change real files and settings, so only approve devices you control. An agent can request access for a paired T3 Connect device. It cannot approve the request, retrieve its code or open a stream through the desktop request tool.

Start Winograd in an unlocked local session with one active display. This keeps the keyboard and mouse on the screen you can see. A virtual monitor can supply that display if your physical panel is off. Locking the session, disabling the last display or putting the host to sleep interrupts access. You can still use normal server features whenever the server is reachable.

Install host tools where the account running Winograd can find them. If you use a Python virtual environment, start Winograd with that environment active.

- **Windows** needs Python 3 with Tk and `pynput`, plus FFmpeg with Desktop Duplication (`ddagrab`). Use the local console session. Windows secure desktops such as elevation prompts interrupt sharing.
- **macOS** needs Python 3 with Tk, `pynput` and the PyObjC Quartz, Cocoa and ApplicationServices frameworks, plus FFmpeg with AVFoundation. Allow Screen Recording and Accessibility for the host in System Settings and restart Winograd.
- **Linux with Wayland** needs an active Wayland session with systemd-logind, Python 3, PyGObject and GTK 4. On Hyprland, install gtk4-layer-shell, grim and wtype, plus libjpeg-turbo and libyuv for faster capture on scaled displays. Other Wayland desktops need Remote Desktop and ScreenCast portal support, libportal with Python introspection, and GStreamer with the PipeWire, base and good plugins. Approve the system prompt on the host when you connect and select the whole monitor with keyboard and pointer access.
- **Linux with Xvnc** can share a dedicated virtual screen without a physical monitor. See the [Xvnc setup](#share-a-linux-xvnc-screen) below.

1. On a fully authorized [paired client](./remote-access.md), open **Desktop** and select **Device Desktop**. Check the host and display. Select **Open permissions on host** and note your client code.
2. At the host, enter that code in the Winograd window, give this client a recognizable name and choose **Enable and trust this device**. Close any request you didn't initiate.
3. Back on your client, choose **Check again**, confirm the target and select **Connect**. Click the screen to type. Physical keys use a US keyboard layout. On mobile, use **Keyboard** to enter up to 256 characters at a time. Use **Take control** to move input between connected viewers. A sharing indicator stays on the host while a viewer is connected.
4. Choose **Disconnect** or close the viewer to leave your apps running. You can return from this client with **Connect** while its pairing remains valid. A replacement pairing or new client requires fresh approval.

### Share a Linux Xvnc screen

Run a Winograd server with Device Desktop support on the Linux computer, as the user who owns the screen. Install Python 3 with Tk and Pillow, plus the LibVNCServer shared library. Use a dedicated, persistent TigerVNC display with localhost-only access, RFB 3.8, VncAuth and shared connections. The server needs access to the X11 session and its process information in `/proc`.

Set `T3CODE_VNC_DISPLAY=99` in the Linux Winograd server environment for the main t3os screen (`:99`) and restart that server. Winograd uses the Xvnc process’s `-rfbport` or 5900 plus the display number. It reads the binary TigerVNC password file at `~/.config/t3os/vncpasswd`. To use a different file, set `T3CODE_VNC_PASSWORD_FILE` to its absolute path. Only its owner should have access. Keep the VNC port private.

For first approval, open the Xvnc screen in a trusted viewer, then follow the Device Desktop steps above. The approval window and Disconnect button appear on that screen. Approvals are separate for each display number and persist across restarts. Revoke them before reusing a number for another session. This screen runs independently of the physical console. Locking the physical console does not end sharing. Disconnect before resizing the screen and check the display again afterward.

Unset `T3CODE_VNC_DISPLAY` and restart the Linux server to return to Wayland.

### End sharing or revoke access

T3 Connect remembers desktop approval when the same device renews its session. Removing a device from T3 Connect and adding it again requires fresh desktop approval. Clients approved on older builds may need one more approval after updating.

### Approve another device remotely

First pair the devices with T3 Connect. Choose one you control to review requests. Approve its desktop access on the host as described above. Open **Open permissions on host** again and select **Make approver** next to that client in the host window. On Windows or macOS, select the client and choose **Make or remove selected approver**. Only the host can assign this role. If you cannot see the option for an older approval, revoke that desktop approval and approve the client again through T3 Connect.

1. On the requesting device, open **Device Desktop** and select **Request remote approval**. Alternatively, ask a Winograd agent on the host to “Request Device Desktop access for my iOS device.” The `t3_desktop_request` tool matches one paired device by OS. If there is no unique match, use the button on the requesting device.
2. Open **Device Desktop** on the requesting device and choose **Check again** to see the five-minute code. Keep it out of chat.
3. On the approver device, open **Device Desktop** and select **Check again**. Under **Desktop access requests**, verify the device and enter the code from its screen. Choose **Approve access** to allow ongoing control, or **Deny**. End active desktop sharing before approving. A wrong code, denial, or timeout requires a new request.
4. On the requesting device, choose **Check again** and **Connect**. It can now control the desktop. It cannot approve other requests unless you separately designate it on the host.

To withdraw approval authority without removing desktop access, choose **Remove approver** on the host. This leaves existing approvals in place. Review those separately.

### Revoke desktop access

On a trusted client, open **Device Desktop** → **Trusted desktop clients**. Choose **Revoke access** beside a device and confirm. This ends all current desktop streams. Other approved devices can reconnect immediately. Removing desktop access leaves the device’s T3 Connect pairing intact.

Use **Disconnect** on the host's sharing indicator to end all viewers and review approved clients. To manage access while idle, open **Desktop** → **Device Desktop** → **Open permissions on host** in Winograd on the host itself. You can do this without a remote request, even with more than one monitor attached. With multiple monitors you can only remove access. In the host window select **Revoke** next to a client or **Turn off and remove all approvals**. Closing the viewer alone keeps the approval.

Changing displays or locking the computer ends sharing. Unlock it locally before reconnecting. Returning to a hidden tab or a backgrounded mobile app also requires a fresh connection. Device Desktop does not offer the virtual machine's snapshots, transfers, clipboard, audio or recording controls.

## Prepare a virtual desktop

Use an x86-64 or ARM64 host. Virtual Desktop runs Linux apps on all three host platforms. On an x86-64 Linux host you can also [install an operating system from an ISO](#install-from-an-iso), including Windows. To test a macOS app, use Device Desktop on a Mac.

- **Linux** needs local rootless Podman and access to KVM for the account running Winograd.
- **Windows and macOS** need the default local rootless Podman machine running for setup. If it exposes KVM, Winograd runs the guest there. Otherwise, install QEMU on the host before first setup for hardware acceleration. Enable Windows Hypervisor Platform on Windows. On macOS, use a build of QEMU with Hypervisor Framework support. Without either accelerator, software emulation can be very slow.

1. Choose the environment that hosts your project. Check the project and worktree shown before you launch.
2. Review the download size and storage location. Select **Set up** on the host you want to use. The first setup needs internet access to download the Linux tools. The test desktop itself runs offline.
3. Choose **Run in new desktop** to explore a clean Linux desktop. To check the setup with an app, choose **Run command**, enter `mousepad`, review the file list and start the desktop.

Check the storage location before resetting Podman. If it starts with `podman-machine-default`, keep that machine running. Removing it deletes the guest disks and snapshots stored there. With host QEMU, Winograd stores disks on the host and can reopen them with the Podman machine stopped. Reinstalling the desktop tools keeps the same storage location while you have saved desktops or snapshots.

The host must stay awake, connected and running Winograd for remote access. Your viewing device needs no installation of the test application. The desktop runs in a separate virtual machine. It has its own files and screen, and agents have no desktop controls.

## Install from an ISO

On an x86-64 Linux host, choose **Install from ISO** to boot your own installer image, such as Windows 10 or 11 or another Linux distribution. Set up Linux desktops first. The first ISO desktop downloads about 100 MB of firmware and TPM tools.

1. Choose **Upload ISO** to send an image from the device you are using, or enter the path of an `.iso` already on the host and choose **Add**. Uploads go straight to the host's desktop storage. Keep the panel open until the upload finishes.
2. Choose **Windows**, **Linux** or **Other**, then the memory, processors and disk size. The disk only uses host space as the guest writes to it.
3. Turn on **Internet access** if the installer needs it. ISO desktops are offline by default, like other virtual desktops. Windows 11 Home and Pro for personal use usually need internet access and a Microsoft account during setup. Whether setup offers a local account depends on the edition and build.
4. Choose **Run in new desktop** and follow the installer. Windows desktops get UEFI with Secure Boot and a TPM 2.0. Use **Ctrl+Alt+Del** under **Desktop tools** when Windows asks for it.

ISO desktops show the guest's own screen. Change the resolution inside the guest. Mouse, keyboard and **Type clipboard** work, but audio, clipboard reading, file transfers and **Run command** need the Linux desktop helper and are unavailable. The keyboard uses a US layout. **Stop** asks the guest to shut down and turns it off after a minute. Snapshots, **Resume** and **Discard** work as they do for Linux desktops. The installer image stays attached, so you can delete it from the ISO list once setup finishes. A snapshot of an ISO desktop can only replace another ISO desktop.

On the phone apps you can view and control ISO desktops. Start them from Winograd on a computer.

## Run several desktops

A host runs up to four desktops at once. Each **Run in new desktop** starts another one and leaves the others running. Use the buttons above the screen to switch between running desktops, or **Open alongside** to show up to four in a grid.

## Check streaming performance

Use Winograd for desktop or open the web app over HTTPS or localhost. For both modes, install FFmpeg on the host with an H.264 encoder. Winograd can use AV1 on supported Intel, AMD and NVIDIA GPUs on Windows and Linux when both FFmpeg and the viewer support it. It also supports hardware H.264 on Linux, Windows and macOS, with software H.264 as a fallback. If the viewer lacks WebCodecs or no suitable video encoder is available, the viewer uses JPEG, which can use more data and deliver fewer frames.

The viewer shows the codec, video data rate, round-trip delay and frames drawn per second. It aims for 60 fps during motion. On a slow connection it reduces the bitrate and can temporarily send a lower-resolution picture. The desktop size and pointer positions stay the same. A still screen can show 0 fps and no video traffic. Audio, controls and connection overhead are separate. For a smoother picture on a slow host, reduce the display resolution.

Existing virtual disks and snapshots keep their original capture software. They can use the new video stream. To get the updated capture software for new desktops on an older setup, save your work, remove the desktop tools under **Manage desktops**, then set up again. Keep any snapshots you need.

## Test a build

Choose an executable in the host project or enter a command to run inside the desktop. Provide any additional project files or directories the app needs, one path per line. Review the list before starting. Use a Linux build for the architecture of the host's Podman engine and include its dependencies. Directory selection skips hidden entries and `node_modules`. The host rejects links and common credential files, but it cannot detect secrets embedded in ordinary files. Keep private data out of the selection. Changes in the desktop stay in its copy. If you rebuild or edit a file, choose **Review files** again before launching.

Click the picture to type. Use **Release** to return keyboard control to Winograd. To try a second build without closing the first one, select **Manage desktops**, choose the other build and use **Open alongside**. **Restart app** can lose unsaved changes in the running app.

To move a file during a test, use the transfer controls under **Desktop tools**. The guest stores transferred files in `Desktop/Transfers`. Use the clipboard controls for individual transfers. Review screenshots and recordings before attaching them to a thread. Recordings capture the picture only. Save or attach a capture before closing the panel. If you chose a different host, open its project thread directly to attach captures there.

## Return later or compare copies

- Close the viewer to leave the desktop running. Open the same project on another paired client to join it. If someone is already using the desktop, choose **Take control** to switch input to your device.
- Disposable desktops expire after the chosen interval without viewers. Check the expiry under **Manage desktops**. Use **Extend** for more time or **Keep desktop** to retain the disk until you discard it.
- Save your work before stopping the desktop or restarting the host. **Resume** starts the saved disk again. Open windows and unsaved changes require the original session to stay running.
- Save a named disk snapshot before an experiment. Choose the snapshot as the starting point to open a separate copy. A snapshot includes saved files. It cannot restore unsaved edits, a Git checkout on the host or data in external services.
- Discarding a desktop deletes that desktop's files. Saved snapshots stay available until you delete them separately.
