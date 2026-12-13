# Where New starts

**New** opens a draft that isn't tied to a project yet. When you send the first message, T3 Code decides where it starts: in a project or as a chat. The chip beside the composer shows the choice, and you can set it yourself.

## What Auto does

With the chip on **Auto**, Jev, TypeSafe's decision model, reads your message and picks the project it is about. Auto never guesses. It starts a project thread only when Jev ran and picked a project.

- **A match**: the thread starts in that project, with your message as its first message.
- **No match**: the message is sent as a chat, and a card offers to turn the chat into a project. See [When nothing matches](#when-nothing-matches).

Routed threads start in the project's own folder, not in a new worktree. A routed thread shows **Routed by Jev** above your first message. Hover it to see how sure Jev was.

When Jev doesn't run or can't answer, the message is sent as a chat. A notification explains why. Nothing is lost or retried.

- **Routing off**: the toast says Auto-routing isn't set up. Choose **Open settings** to turn on Jev.
- **No API key**: the toast asks you to add a TypeSafe API key. Choose **Open settings** to add it.
- **A rejected key**: **TypeSafe rejected the API key** stays visible until you dismiss it or choose **Open settings** to update the key for that environment.
- **No answer in time**: the toast says Jev couldn't pick a project in time.

## When nothing matches

When Jev ran and found no matching project, the chat shows a **No project matched** card.

- **Create project** asks for a name, prefilled with the chat's title, and a **Parent project**. The parent is **Top level** unless you pick a project to put the new one inside. Choose **Create** to turn the chat's folder into a project and move the chat into it. Choose **Cancel** to go back. If the chat is still running a turn, the button is unavailable until the turn finishes.
- **Keep as chat** hides the card for that chat on this device. Another device can show the card again.

The card also goes away when the chat leaves **Chats**.

## Turn on Jev

1. Open **Settings → Chat → Chat routing**.
2. Enter your **TypeSafe API key**. The key can also come from [Secrets](./secrets.md).
3. Turn on **Route chats to projects**.

The setting belongs to the environment, so it applies to every client connected to that server, including remote and tunnel connections. Changing it needs permission to change settings on that environment.

## Choose it yourself

Open the chip beside the composer and pick:

- **Auto**: Jev picks the best-matching project. The message is sent as a chat when nothing matches or routing is off.
- **Chats**: send a chat, without a project.
- **A project**: start in that project.

A chip you set skips Jev, so nothing is sent to TypeSafe. `Shift`-click **New** to start in the current project, or press `mod+alt+n` to start a chat.

## The first coding task in a project

Your message is sent as soon as you press send, and opens in its new thread right away. If you haven't yet confirmed coding in that project, the thread shows a card, **Coding task in <project>?**, under your message, and the agent waits for your answer. The card names the permission level the thread will use: the project's default [permission mode](./permission-modes.md), limited by what the provider supports and any [managed policy](./managed-policy.md). A thread that's waiting shows as needing you.

- **Start** runs the thread in the project at that level.
- **Keep as chat** turns the same thread into a chat and runs it there.

It's asked once for each project. You can type a follow-up while a thread waits; it's sent after your first message. If a waiting thread is stopped before you answer, the card comes back the next time it would run. Reset the question with **Reset** on **Coding confirmation** in [Project settings](./project-settings.md#ask-before-new-starts-a-coding-task).

## If it starts in the wrong place

- A chat that should be a project: choose **Turn into project** from the thread menu.
- Many past chats that belong in projects: choose **Organize** from the thread list's filter menu, with **Show** set to **Chats**, to have Jev propose where they go. See [Organize](./organize.md).
- A thread that started in the wrong project: archive it, then send the message again from **New** with the chip set to the right project.

## What is sent to TypeSafe

When Jev routes the first message of a New draft, the server sends TypeSafe:

- Your message, up to its first 4,000 characters.
- For each project: its name, folder, recent thread titles, and the start of its README. A [sub-project](./project-settings.md#nest-projects) also sends its path, such as "College / CO510", so Jev can tell it from a project with the same name.

Nothing else leaves the server for routing. Your code and attachments are not sent. Only your 24 most recently active projects are considered, so a project you haven't used in a while won't be picked. A project counts as active when a thread in it or in one of its sub-projects was.

## Limitations

- The mobile app starts new tasks where you pick; it doesn't route.
- Only the first message of a New draft is routed. Later messages go to the thread they were sent in.
- Routing doesn't look at chats you already have. [Organize](./organize.md) does, when you ask it to.
