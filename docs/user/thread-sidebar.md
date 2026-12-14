# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so T3 Code blocks branch switches while one is running.

## Start a thread

- **Web and desktop**: **New** at the top of the sidebar (`mod+n`) opens a draft, and your first message decides where it starts: a project or a chat. See [Where New starts](./chat-routing.md). Each project in the sidebar also has its own new-thread button, and `Shift`-click on **New** starts in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- **Defaults**: New threads inherit your last model and mode unless the project sets its own model default.

### Start a chat

Threads don't require a project. Press `mod+alt+n` on web/desktop, or set the chip beside the composer to **Chats**, to start a chat. Each chat gets its own folder at `~/.t3/chats/<date>-<slug>-<id>`.

- [Where New starts](./chat-routing.md) explains how a plain **New** picks between a chat and a project.
- Deleting a chat leaves its folder on disk.
- Coding controls are hidden: Git branch, worktree, diff, terminal, open-in-editor, and project scripts. **Files** stays available. Chats are unavailable if your T3 data directory itself is inside a Git repo.
- Choose **Turn into project** from the thread menu to promote the folder into a real project in place, then **Initialize Git** if needed.
- Chats started before this version lived in `~/.t3/scratch`. The first time the new version starts, T3 Code moves them to `~/.t3/chats`. Your threads and files stay intact. A chat with a turn still running keeps working from its old folder and moves the next time the server starts.

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in a new thread to submit it and immediately open another draft with the same workspace mode and base branch.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

## Move a thread on the same machine

Choose **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, T3 pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by T3 Code. Use **Move to project…** when you want to attach it to a project again.

## Sidebar layout and organization

- **Resize or hide** (web/desktop): Drag the sidebar's right edge past its minimum width to hide it; hover the left window edge and click or drag the handle to bring it back.
- **Drop files onto a thread** (web/desktop): Drag files from your computer onto any thread row to open it and attach them to its composer.
- **Filter by project** (web/desktop): Choose a top-level project in the header filter to see its threads and sub-projects. `Cmd`-click or `Option`-click (`Ctrl`-click or `Alt`-click on Windows/Linux) adds or removes a project, as does `Cmd/Ctrl+Enter` or `Alt+Enter` on the highlighted row.
- **Pin and reorder**: Pin a thread from its menu or drag threads between **Pinned**, **Active**, and **Settled** (or drag out of **Snoozed** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu. Custom order syncs across devices (requires an up-to-date server).
- **Undo** (web/desktop): Unpinning, settling, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`).
- **Titles**: Choose **Regenerate title** from a thread's menu, or customize title style in **Settings → Threads → Text generation → Thread title instructions** (global or per-project).
- **Notes** (web/desktop): Right-click a thread and choose **Add note…** to pin a short reminder under its title in the sidebar, such as what's left to do. Notes sync to every device connected to that machine. Choose **Edit note…** and clear the text to remove one.

### Thread tabs (web/desktop)

Every thread you open gets a tab at the top of the conversation, like a browser; opening a thread that already has a tab switches to it. Click the open tab's title for the thread menu, or double-click it to rename. Close a tab with its **×** or a middle-click, and use **+** to start a thread in the current project. Tabs are remembered on this device.

### Topics, projects, and branches (web/desktop)

By default the sidebar groups active threads by topic. To list them under their project instead, choose **Group by → Project** from the filter button next to **Search**. The choice is remembered on this device.

When you select a project with sub-projects or copies on multiple machines, the sidebar defaults to **Group by Project**. You can change this view independently of **All projects**.

Copies of the same repository share a folder. With the default grouping setting, folders with the same name on different machines also share a folder unless the name is ambiguous or the repositories differ. Use **+** beside a machine’s name to start a thread there. Each machine keeps its own files and threads.

**Group by Topic.** Threads working toward the same goal share a topic. A topic needs at least two threads. Its header shows the topic's name, how many threads it holds, and a one-line summary, with the threads below it, newest first. Click a header to fold the topic. Folded topics are remembered on this device.

- **Placement**: T3 Code places a thread in a topic once its title is generated. The first time you run a version with topics, it also groups threads from the last 30 days.
- **Group by hand**: Drag a thread onto another ungrouped thread to name a new topic for the two, or onto a topic's header or one of its threads to add it to that topic.
- **Rename**: Choose **Rename topic** from the header's menu. T3 Code keeps your name.
- **Remove**: Choose **Remove from topic** in a thread's menu to take it out for good.
- **Limits**: Topics never span machines. Subagents, scheduled runs, and archived threads are never grouped. A thread that belongs to no topic is an ordinary row in the same list.

A topic holds whatever the **Show** filter lets in. With **Show → Everything**, one topic can hold both chats and project threads. With **Chats** or **Projects**, it holds only that kind, and a topic with one remaining thread shows as a plain row.

**Group by Project.** Active threads are listed under their project, newest first. Chats are listed together under a **Chats** heading. Projects stay open, except a project that has [sub-projects](./project-settings.md#nest-projects). Its header folds the sub-projects and their threads away, and folded projects are remembered on this device. To hide a project, deselect it in the **Projects** picker at the top of the sidebar. Threads on a Git branch nest under that branch's line, which you can fold.

In both groupings, Pinned threads stay above the list, and Working, Snoozed, and Settled sections sit below it. Drag-reordering is off here (dragging a thread onto the composer still works).

While a thread runs, or waits on subagents, watched PRs, or monitors, it leaves its topic or project for the **Working** section. When it finishes, fails, or needs input, it returns to the top of its topic or project marked **Done** until you open it. Settle it once you're finished with it.

**Needs a look**, above the list, shows the projects whose threads are waiting on you, have failed, or finished unread; click one to open its most urgent thread. A folded section, branch, or topic shows a colored dot for the most urgent thread it hides.

**Scheduled** at the top of the sidebar swaps the thread list for your scheduled tasks and webhooks; click it again to go back. It lists them with failures marked and the time until each next run. Click one to open it in **Settings → Scheduled tasks**.

### Filter the thread list (web/desktop)

Chats and project threads share one list. The filter button next to **Search** narrows it and sets how it is grouped. Group by is a setting, not a filter, so the filter dot ignores it and **Reset** leaves it as it is.

- **Show**: **Everything** is the usual list. **Chats** shows only threads started without a project, and **Projects** only threads that belong to a project. The command palette has **Show chats in sidebar**, **Show projects in sidebar**, and **Show everything in sidebar**.
- **Group by**: **Topic** (the default) or **Project**.
- **Status**: **Active** is the usual list. **Needs you**, **Working**, and **Settled** show only those threads, and **All** opens the Snoozed and Settled sections too.
- **Last activity**, **Machine** (with more than one connected), and **Scheduled runs** hide older threads, other machines' threads, or threads your scheduled tasks started. Scheduled runs from before this version of T3 Code stay listed.

Filters are remembered on this device. A dot on the button means one is on, and a line at the end of the list counts the threads it hides, with **Reset**. The thread you have open is never hidden, and **Needs a look** and search ignore these filters. The command palette also has **Reset sidebar filters**.

### Work threads and Discussions

A project thread is a **Work thread** once it has changed files, and a **Discussion** until then. A Work thread stays one even if you revert its changes. A thread that delegated work to a thread in its own worktree stays a Discussion. Files changed in a shared checkout while a thread's turn runs count toward that thread. Chats have no kind and show no icon. The project page has an **All / Work / Discussion** filter, remembered per project on this device.

## Settle, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                         |
| ----------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settle**  | Task is done for now | Moves to **Settled**; stays searchable; any new message reactivates it. Closes idle terminals (and stops actions with `stopOnSettle: true`).   |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                  |
| **Archive** | Out of the way       | Leaves sidebar and search; lives in **Settings → Archive**. Refuses new messages (including from agents and scheduled tasks) until unarchived. |

> Tip: If a scheduled task targets a thread, settle it instead of archiving—archiving causes scheduled runs to fail.

### Settlement rules and hooks

- **Automatic settlement**: By default, environments settle threads after 7 days of inactivity or when their linked PR merges/closes (even while your apps are closed). Active work, pending questions/approvals, and waited-on background work block auto-settlement. Configure rules in **Settings → Threads** (per environment or **All environments**), including **Keep threads with a PR**.
- **Per-thread override**: Open a thread's menu → **Auto-settle behavior → Never** to exempt a single thread.
- **Drag-to-settle** (web/desktop): Press and drag down/up from a thread's **Settle**, **Un-settle**, or **Wake** button to act on a contiguous range (`Esc` cancels).
- **Offline settle/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup on settle**: Enable **Run in the thread's worktree when the thread settles** on a project action (or `"runOnSettle": true` in `t3.json`), e.g. `cargo clean`, to reclaim disk space automatically in worktree threads.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. **Snooze → Indefinitely** keeps a thread snoozed until you wake it (it still wakes early on approvals, questions, errors, or new messages). Choose **Wake thread** to bring a thread back early.

## Link a pull request

The server automatically links open PRs matching an unsettled thread's branch. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it. Linked PRs participate in auto-settlement.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches). On mobile, use the thread list search (or `Cmd+K` on iPad with a keyboard).
- **Copy reference**: Copies the linked PR URL if one exists, otherwise a thread link that pastes into any composer as a thread chip. Use **Copy → Thread** (or **Copy thread** on mobile) to force a thread link, or **Thread ID** for scripts and the `t3` CLI.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**).
- **Subagents**: Follow delegated work from the conversation card or **Agents**. Stopping a parent thread also stops its delegated subagents. Subagents started internally by the provider are read-only; message the parent thread instead.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show/hide rows.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.
