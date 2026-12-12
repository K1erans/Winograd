# Integrated desktop

Proposed product experience for Winograd

Open a project on any paired device and use a full desktop as if you were sitting at the
machine. The app and its dependencies stay on the selected host. You control the mouse,
keyboard and pace of testing. The entire flow works without an agent or a chat message.

## A session worth designing for

You're testing a photo editor on a laptop. Open **Desktop** beside the thread and choose
**Run in new desktop**. A Linux desktop opens on your home server with the current build
running. Drag three sample photos from its file manager into the app. Resize the window
mid-import, cancel the second import, then try undo with the keyboard. Listen for the
completion sound. Switch to full screen to judge how the canvas feels under the pointer.

Something jumps as you resize. Leave the window exactly where it is. Open the previous
build alongside it with the same sample files and window size. Repeat the gesture yourself.
If useful, circle the jump on a screenshot and attach it to the thread. When a fix is
ready, open it alongside the original, which still has your unsaved edits.

## Open and control the machine

- **Desktop** sits beside Browser and Device. Open it from the project thread, command
  palette or a configurable shortcut. Resume an existing desktop, start a clean one in
  one click using saved defaults, or launch a build directly into a new one.
- Show the host, operating system, project, build and session name before launch and on
  return. Offer only compatible hosts and explain missing capabilities. Never silently
  download or run the app on the viewing device if the host is unavailable.
- Let the user choose a project run command, an existing build on the host or an empty
  desktop. Show launch progress and offer logs, retry and cancel. When a new build is
  ready, offer **Restart app** and **Open alongside**. Never replace a running build
  automatically during a manual test.
- Start in a resizable panel. Expand to a separate window or full screen, then return to
  the thread without restarting the app. Let the user fit the picture, view actual pixels
  or resize the remote display. Opening chat must preserve a chosen test resolution.
- Provide the whole graphical session, including the taskbar, file manager, terminal,
  settings, secondary windows, native menus, file pickers and permission dialogs. The
  desktop remains usable if the app crashes or exits.
- Support precise pointing, hover, right-click, double-click, scroll, drag across windows,
  text selection, keyboard shortcuts, international text input and audio playback with mute.
  Show where keyboard input goes. Provide a visible way to release capture and a menu for
  shortcuts the local OS or browser intercepts.
- On phones and tablets, offer direct touch and a trackpad mode with a precise cursor,
  pinch to zoom, a keyboard with modifiers and support for a connected mouse and keyboard.
  Keep the focused field visible when the keyboard opens.

## Keep control across devices

Web, desktop and both mobile clients join the same running session over a local or remote
connection. One device controls input at a time. A second device can watch, then explicitly
take control. Show the change on both devices and release held keys and mouse buttons.
Agents have no desktop access by default. Opening the desktop never hands them control.

If the connection drops, mark the picture as disconnected immediately on detection. Stop
accepting input and never replay stale clicks after reconnect. Return to the same windows,
dialogs and unsaved work while the host session is alive. If the host restarted, show what
can be recovered before offering a fresh session.

## Keep, compare or discard

| Action               | Expected result                                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Close the tab        | Disconnect the viewer. Leave the session running and show when it will expire.                                                                                          |
| Keep desktop         | Preserve the named environment, installed tools and files across sessions. Show whether stopping it will lose open apps or unsaved work.                                |
| Save snapshot        | Save a named restore point for the test desktop. State whether it includes running apps or only disk state.                                                             |
| Restore or duplicate | Open a copy by default. Confirm before replacing current state. Never roll back the project's Git checkout or external services.                                        |
| Compare builds       | Run multiple independent desktops per project from the same snapshot. Label each build, keep input separate and allow side-by-side or quick switching on small screens. |
| Record or annotate   | Start and stop recording explicitly, or mark up a screenshot. Review, attach or discard the result without interrupting the test.                                       |
| Discard desktop      | Confirm what will be deleted. Remove the disposable environment and leave separately saved snapshots intact.                                                            |

Automatically clean up abandoned disposable desktops after a visible, configurable idle
period. Warn before expiry and offer **Extend** and **Keep**. Exclude active sessions,
recordings, persistent desktops and saved snapshots from automatic deletion.

## Boundaries and quality

- Start with isolated Linux desktops on compatible remote hosts. The viewing device can
  run a different OS. Windows and macOS builds need compatible environments of their own.
- Give the test desktop a copy of the selected build and test data. Keep the host's
  personal desktop, credentials, private files and other sessions out of reach. Make
  clipboard sharing and file transfers explicit, directional and revocable.
- Keep the active view responsive under load. Prefer a current frame over a queue of old
  frames. Reduce bandwidth when idle and stop streaming to hidden viewers. Show connection
  quality so the tester can distinguish network delay from application behaviour.
- Proposed targets on a healthy LAN at 1080p are 60 fps during motion and under 80 ms
  from input to visible response at the 95th percentile. Measure drag, typing and scroll
  on real clients. Report remote and relay results separately.

## Acceptance walkthrough

With agent access off, launch a build remotely, drag in a test file, make an edit and
open the Save As dialog. Switch from laptop to phone with the dialog open, take control,
disconnect and reconnect. Verify the edit survives, no input repeats and the laptop can
regain control. Compare a second build from a snapshot, discard it and confirm the first
desktop is unchanged. Check that no app installation or project checkout was required on
either viewing device.
