# Organize your chats

Organize points Jev at your past chats. It proposes moving each chat that fits an existing project into that project, and it groups the remaining chats that share a topic into proposed new projects. You review every proposal on one board. Nothing moves until you accept it.

## What Organize does and doesn't do

- **It only proposes.** Chats stay where they are until you accept a group. Accepted moves can be undone in one action.
- **It only looks at chats in Chats.** It never looks at chats that are already in a project, archived chats, threads that another thread started (such as subagent threads), or chats in the middle of a handoff.
- **It only looks back so far.** A sweep covers chats where the last message you sent in the chat is within the lookback, 30 days by default. See [Change the lookback](#change-the-lookback).
- **It looks at 200 chats at most.** A sweep takes the 200 most recent chats in the lookback. Organize says how many older chats it left out, before the sweep and after it. Chats you accept leave Chats, so the next sweep reaches further back.

## What Jev sees

For each chat, Jev reads its title and the start of its first message, cut to the same length as [routing](./chat-routing.md#what-is-sent-to-typesafe). Jev sees nothing else from the chat. Your code, later messages, and attachments are not sent.

To match chats to projects, the sweep also sends the project details that routing sends: each project's name, path, folder, recent thread titles, and the start of its README. Only your 24 most recently active projects are considered.

Each chat takes at least one call to TypeSafe. A sweep over many chats makes many calls with your TypeSafe key.

Organize needs **Route chats to projects** turned on and a working TypeSafe API key. See [Turn on Jev](./chat-routing.md#turn-on-jev). When either is missing, Organize explains why, links to the setting, and sends nothing.

## Open Organize

Organize is in the filter menu of the thread list. See [Filter the thread list](./thread-sidebar.md#filter-the-thread-list-webdesktop).

1. Open the filter button next to **Search** and set **Show** to **Chats**.
2. Choose **Organize** near the bottom of the menu.

The item appears only while **Show** is **Chats**, and only for an environment whose server supports Organize.

Each environment has its own board, lookback, and TypeSafe key. With more than one environment connected, the item opens the machine you picked under **Machine**. With **Machine** on **All**, it opens the primary environment, the one this app was opened from. A server picker at the top of the board switches between the environments that support Organize.

## Start a sweep

1. Check the count and the lookback shown on the board. They tell you how many chats Jev will read and how many older chats it will leave out.
2. Choose **Start**.

**Start** isn't offered when no chat falls inside the lookback, or when Jev isn't set up.

The sweep runs on the server in the background, one at a time. The board shows how many chats Jev has looked at so far, and proposals appear when the sweep finishes. You can leave the page while it runs. You can't cancel a sweep.

While a sweep runs, you can't rename, move, drop, or accept proposals. Those controls wait until it finishes. You can still undo an accepted group.

### Run Organize again

While proposals are on the board, **Run again** sits above them instead of **Start**. A dialog asks you to confirm, because a new sweep replaces the open proposals and your edits to them. Your renames, parent choices, and moves are lost.

The new sweep remembers what you turned down. Groups and chats you dropped or left out aren't proposed again. Accepted groups stay on the board while you can still undo them. **Start** returns once nothing is left to review.

## What Jev proposes

Jev works in two steps.

1. **Existing projects.** Jev scores each chat against your projects. When one project fits well, the chat is proposed for that project. The group shows the project's path, such as "College / CO510".
2. **New projects.** Jev compares each remaining chat with the groups found so far. A chat joins the group it fits best, or starts a group of its own. A group with three or more chats on one topic is proposed as a new project, named after its first chat. A group with fewer than three chats isn't shown. Later chats can still join it.

Jev proposes a match only when it is confident. A chat that fits nothing stays in Chats and doesn't appear on the board.

## Review the board

The board lists project groups first, then new groups. Each group shows its chats.

- **Move a chat.** Drag it by its grip to another group. You can also open the chat's **Move to…** menu, which lists the other groups and an option to leave the chat in Chats. A chat is in at most one group.
- **Leave a chat in Chats.** Move it out of its group. Organize won't propose that chat for that project again. If the chat came from a new group, Organize won't put it in any new group again.
- **Rename a new group.** The new project gets this name.
- **Pick a parent for a new group.** Choose a project to put the new project inside, or choose no parent. Chats and archived projects aren't listed.
- **Drop a group.** Its chats stay in Chats. A dropped project group isn't proposed for those chats again. The chats of a dropped new group aren't grouped again.
- **Accept.** Accept one group, or accept all groups.

A group that loses its last chat disappears. Project groups can't be renamed, because the project already exists.

The board is stored on the server. It survives a reload and shows the same proposals on every client connected to that environment.

### Chats that can't move right now

A chat that can't move yet is marked **Can't move now**, with the reason beside it. A chat can't move while it is still working, while it saves a checkpoint, or while a handoff is in progress. When a project group's project is archived or gone, every chat in the group says so. The reasons update as chats start and finish runs.

On accept, Organize checks each chat again and skips the ones that can't move. A chat you moved out of Chats yourself is skipped too. Skipped chats stay in Chats. The group lists each skipped chat with its reason. A later sweep may propose them again.

## Accept a group

Accepting a project group moves each movable chat into the project.

Accepting a new group first creates the project with the name and parent you chose, then moves the chats into it. The new project gets a new folder. If the project can't be created, nothing moves and the group shows the error. If no chat in the group can move, no project is created.

A moved chat keeps its conversation. From then on it works in the project's folder. Its old Chats folder and the files in it stay on disk, and Organize records that folder so undo can put the chat back.

If at least one chat moved, the group moves to **Done**, and skipped chats show **Not moved** with their reasons. If none moved, the group stays under review.

## Undo an accepted group

A group in **Done** has an **Undo** action while at least one of its chats is still where Organize put it.

Undo returns each of those chats to Chats and to its original folder. Two cases differ.

- A chat you moved by hand after accepting, archived, or deleted stays where it is. The group reports why it didn't return.
- A chat whose original folder is gone gets a new Chats folder.

Undoing a new group also archives the project Organize created, when it has no threads and no sub-projects left. A project that still holds either stays.

An accepted group leaves the board once nothing in it can be undone. That happens after you undo it, and after you move its chats elsewhere by hand. The result of an accept or undo stays on the page until you leave it.

## Change the lookback

Open **Settings → Chat → Chat routing** and set **Organize looks back**, in days. The default is 30. The range is 1 to 365. The setting belongs to the environment, like the rest of chat routing. The next sweep uses it. The count shown before a sweep starts uses it too.

## Quiet suggestions in the sidebar

When a new chat's first turn finishes, T3 Code compares that chat with the topics Organize already found, using one call to TypeSafe. Later turns don't trigger it. When this gives three chats on one topic, Organize adds a new group to the board and the sidebar shows a quiet notice with **Review** and a dismiss action. A new chat that matches a proposed new group joins it, and the notice appears again.

- The notice appears only while routing is on and the key works. With routing off, nothing is sent.
- It looks at chats in Chats that aren't on the board yet. The lookback doesn't apply.
- It doesn't run while a sweep is running.
- **Review** opens the board of the environment that made the suggestion. Dismissing the notice, or opening the board, clears it. The suggestion stays on the board.
- A chat you dropped or left out of any group isn't suggested again.

## When a sweep stops early

When a sweep stops, the board says how many chats Jev looked at, why it stopped, and that you can run Organize again to look at the rest.

- **Jev stops answering partway.** The sweep keeps the groups it found from the chats Jev answered. Chats it didn't reach aren't proposed. If it stops before Jev answers any chat, the board stays as it was.
- **TypeSafe rejects the key.** The sweep stops with a link to the setting. Check the key in **Settings → Chat → Chat routing**.
- **Routing is turned off, or the key is removed, while the sweep runs.** The sweep stops and says so, with the same link.
- **You haven't set Jev up.** Organize doesn't start. It shows what's missing and links to the setting.

After a stop, choose **Run again** if groups are waiting for review, or **Start** if none are. The new sweep starts over with the newest chats still in Chats.

## Limitations

- Organize needs an up-to-date server. The **Organize** menu item is hidden for environments that don't support it.
- Organize is on web and desktop. The mobile app doesn't have it.
- A client without permission to change an environment sees Start, Accept, Undo, and the edit controls turned off.
- Organize doesn't regroup chats that are already in projects.
- Jev scores topics. It doesn't write names or summaries, so a new group's name is the title of its first chat. Rename it on the board.
