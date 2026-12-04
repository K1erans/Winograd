# Chat routing

Chat routing lets Jev, TypeSafe's decision model, pick the project a **New chat** is about. Send a message from a New chat and the thread starts in the matching project instead of as a scratch thread. It is off by default.

## Turn it on

1. Open **Settings → Chat → Chat routing**.
2. Enter your **TypeSafe API key**. The key can also come from [Secrets](./secrets.md).
3. Turn on **Route chats to projects**.

The setting belongs to the environment, so it applies to every client connected to that server, including remote and tunnel connections. Changing it needs permission to change settings on that environment.

## What is sent to TypeSafe

When you send the first message of a New chat, the server sends TypeSafe:

- Your message, up to its first 4,000 characters.
- For each project: its name, folder, recent thread titles, and the start of its README.

Nothing else leaves the server for routing. Your code and attachments are not sent. Only your 24 most recently active projects are considered, so a project you haven't used in a while won't be picked.

## What happens next

- **One match**: the thread starts in that project, with your message as its first message.
- **Several matches**: one thread starts in each of the three best matching projects, in parallel, all with your message. You land on the best match; the others appear in the sidebar.
- **No match**: the message is sent as a normal chat, as it would be with routing off.

Routed threads start in the project's own folder, not in a new worktree.

A routed thread shows **Routed by Jev** above your first message. Hover it to see how sure Jev was.

## Send a New chat without routing

On a New chat, turn off **Route with Jev** in the composer to send that message as a plain chat.

## When routing cannot run

If routing fails, or routing is on but no API key is set, the message is sent as a plain chat and a notice says why. Nothing is lost or retried.

## Limitations

- The mobile app sends New chats as plain chats for now.
- Only the first message of a New chat is routed. Later messages go to the thread they were sent in.
