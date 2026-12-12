# Use a remote desktop

Open a project thread, open the right panel and choose **Desktop**. You can also search the command palette for **Open desktop**. You can use the rest of Winograd while a desktop runs or leave desktop support unset.

**Virtual Desktop** opens by default. Use it to test apps in isolation. Choose **Device Desktop** only if you want to see and control the existing screen of the selected computer. You can leave a virtual desktop running while you switch. Neither mode is required for everyday Winograd use.

## Control the host computer

Device Desktop starts off. It shares your real session, including open apps, notifications and any sensitive information on screen. People at the computer can see your actions. A trusted client can change real files and settings, so only approve devices you control. Agents have no Device Desktop controls.

The host needs an active, unlocked local Linux session running Hyprland with its display on. Start Winograd from that session. It needs Python 3, PyGObject, GTK 4, gtk4-layer-shell, grim and wtype, plus a compositor that reports its lock state and supports screen capture and virtual input. Keep one display enabled so your keyboard and mouse always target the screen you can see. A headless server, locked screen or sleeping computer cannot provide Device Desktop. You can still use normal server features whenever the server is reachable.

1. On a fully authorized [paired client](./remote-access.md), open **Desktop** and select **Device Desktop**. Check the host and display. Select **Open permissions on host** and note your client code.
2. At the host, enter that code in the Winograd window, give this client a recognizable name and choose **Enable and trust this device**. Close any request you didn't initiate.
3. Back on your client, choose **Check again**, confirm the target and select **Connect**. Click the screen to type. Physical keys use a US keyboard layout. On mobile, use **Keyboard** to enter up to 256 characters at a time. Use **Take control** to move input between connected viewers. A sharing indicator stays on the host while a viewer is connected.
4. Choose **Disconnect** or close the viewer to leave your apps running. You can return from this client with **Connect** while its pairing remains valid. A replacement pairing or new client requires fresh approval.

### End sharing or revoke access

Use **Disconnect** on the host's sharing indicator to end all viewers and review approved clients. To manage access while idle, open **Desktop** → **Device Desktop** → **Open permissions on host** in Winograd on the host itself. You can do this without a remote request, even with more than one monitor attached. With multiple monitors you can only remove access. In the host window select **Revoke** next to a client or **Turn off and remove all approvals**. Closing the viewer alone keeps the approval.

Changing displays or locking the computer ends sharing. Unlock it locally before reconnecting. Returning to a hidden tab or a backgrounded mobile app also requires a fresh connection. Device Desktop does not offer the virtual machine's snapshots, transfers, clipboard, audio or recording controls.

## Prepare a virtual desktop

1. Choose the environment that hosts your project. Check the project and worktree shown before you launch. The host needs x86-64 Linux, KVM access and rootless Podman available to the account running Winograd.
2. Review the download size and storage location. Select **Set up** on the host you want to use. The first setup needs internet access to download the Linux tools. The test desktop itself runs offline.
3. Choose **Run in new desktop** to explore a clean Linux desktop. To check the setup with an app, choose **Run command**, enter `mousepad`, review the file list and start the desktop.

The host must stay awake, connected and running Winograd for remote access. Your viewing device needs no installation of the test application. The desktop runs in a separate virtual machine. It has its own files and screen, and agents have no desktop controls.

## Test a build

Choose an executable in the host project or enter a command to run inside the desktop. Provide any additional project files or directories the app needs, one path per line. Review the list before starting. Use a self-contained Linux build or include its dependencies. Directory selection skips hidden entries and `node_modules`. The host rejects links and common credential files, but it cannot detect secrets embedded in ordinary files. Keep private data out of the selection. Changes in the desktop stay in its copy. If you rebuild or edit a file, choose **Review files** again before launching.

Click the picture to type. Use **Release** to return keyboard control to Winograd. To try a second build without closing the first one, select **Manage desktops**, choose the other build and use **Open alongside**. **Restart app** can lose unsaved changes in the running app.

To move a file during a test, use the transfer controls under **Desktop tools**. The guest stores transferred files in `Desktop/Transfers`. Use the clipboard controls for individual transfers. Review screenshots and recordings before attaching them to a thread. Recordings capture the picture only. Save or attach a capture before closing the panel. If you chose a different host, open its project thread directly to attach captures there.

## Return later or compare copies

- Close the viewer to leave the desktop running. Open the same project on another paired client to join it. If someone is already using the desktop, choose **Take control** to switch input to your device.
- Disposable desktops expire after the chosen interval without viewers. Check the expiry under **Manage desktops**. Use **Extend** for more time or **Keep desktop** to retain the disk until you discard it.
- Save your work before stopping the desktop or restarting the host. **Resume** starts the saved disk again. Open windows and unsaved changes require the original session to stay running.
- Save a named disk snapshot before an experiment. Choose the snapshot as the starting point to open a separate copy. A snapshot includes saved files. It cannot restore unsaved edits, a Git checkout on the host or data in external services.
- Discarding a desktop deletes that desktop's files. Saved snapshots stay available until you delete them separately.
