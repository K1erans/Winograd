# Where New starts

**New** opens a draft that isn't tied to a project yet. When you send the first message, T3 Code decides where it starts: in a project, in several projects, or as a chat with no project. The chip beside the composer shows the choice, and you can set it yourself.

## What Auto does

With the chip on **Auto**, Jev, TypeSafe's decision model, reads your message and picks the project:

- **One match**: the thread starts in that project, with your message as its first message.
- **Several matches**: one thread starts in each of the three best matching projects, in parallel, all with your message. You land on the best match; the others appear in the sidebar.
- **No match**: the message is sent as a chat.

Routed threads start in the project's own folder, not in a new worktree. A routed thread shows **Routed by Jev** above your first message; hover it to see how sure Jev was.

When Jev can't answer, **Auto** starts in the project you used last. With no projects, it sends a chat.

- **Routing off**: the message starts in the project you used last, with no notice.
- **No API key, a rejected key, or no answer in time**: the message starts in the project you used last, and a notice says why Jev didn't decide. Nothing is lost or retried.

## Turn on Jev

1. Open **Settings → Chat → Chat routing**.
2. Enter your **TypeSafe API key**. The key can also come from [Secrets](./secrets.md).
3. Turn on **Route chats to projects**.

The setting belongs to the environment, so it applies to every client connected to that server, including remote and tunnel connections. Changing it needs permission to change settings on that environment.

## Choose it yourself

Open the chip beside the composer and pick:

- **Auto**: as above.
- **No project**: send a chat in a scratch folder.
- **A project**: start in that project.

A chip you set skips Jev, so nothing is sent to TypeSafe. `Shift`-click **New** to start in the current project, or press `mod+alt+n` to start a chat.

## The first coding task in a project

Your message is sent as soon as you press send, and opens in its new thread right away. If you haven't yet confirmed coding in that project, the thread shows a card, **Coding task in <project>?**, under your message, and the agent waits for your answer. The card names the permission level the thread will use: the project's default [permission mode](./permission-modes.md), limited by what the provider supports and any [managed policy](./managed-policy.md). A thread that's waiting shows as needing you.

- **Start** runs the thread in the project at that level.
- **Keep as chat** turns the same thread into a **No project** chat and runs it there.

It's asked once for each project. If a message starts threads in several projects, each project that isn't confirmed has its own card, and the others start at once. You can type a follow-up while a thread waits; it's sent after your first message. If a waiting thread is stopped before you answer, the card comes back the next time it would run. Reset the question with **Reset** on **Coding confirmation** in [Project settings](./project-settings.md#ask-before-new-starts-a-coding-task).

## If it starts in the wrong place

- A chat that should be a project: choose **Turn into project** from the thread menu.
- A thread that started in the wrong project: archive it, then send the message again from **New** with the chip set to the right project.

## What is sent to TypeSafe

When Jev routes the first message of a New draft, the server sends TypeSafe:

- Your message, up to its first 4,000 characters.
- For each project: its name, folder, recent thread titles, and the start of its README.

Nothing else leaves the server for routing. Your code and attachments are not sent. Only your 24 most recently active projects are considered, so a project you haven't used in a while won't be picked.

## Limitations

- The mobile app starts new tasks where you pick; it doesn't route.
- Only the first message of a New draft is routed. Later messages go to the thread they were sent in.
