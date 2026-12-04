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

The first time a message from New would start a coding task in a project, a card asks **Coding task in <project>?** It names the permission level threads will use there: the project's default [permission mode](./permission-modes.md), limited by what the provider supports and any [managed policy](./managed-policy.md).

- **Start** starts the thread.
- **Keep as chat** sends the message as a chat instead.

It's asked once for each project. Reset it with **Reset** on **Coding confirmation** in [Project settings](./project-settings.md#ask-before-new-starts-a-coding-task).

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
