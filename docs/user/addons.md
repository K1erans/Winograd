# Add-ons

Add-ons (Labs) extend T3 Code with one TypeScript file. An add-on can add settings, run code on the server, add rows and views to the app, add commands to the command palette, and react to schedules and thread events. You install one by pasting it into Settings. There is no rebuild and no restart.

An add-on belongs to the environment it is installed on. Every client connected to that server sees it, and a desktop app connected to a remote server shows that server's add-ons.

## Trust

An add-on runs on the server with the same access as the user the server runs as. It can read files, run programs, and use the network. Installing an add-on is the same as running a script you downloaded. Install only code you wrote or have read.

What an add-on adds to the interface is held to tighter limits. Its CSS is filtered like theme CSS, so it cannot load images or fonts or send data anywhere. Its custom views run in a sandboxed frame that cannot reach the rest of the app, your browser storage, or the desktop app. Secret settings stay on the server and are never sent to a client.

## Turn on add-ons

Add-ons are off until you turn on **Settings → Labs → Add-ons** on the server that will run them. While the switch is off, T3 Code loads nothing and watches no files. Turning the switch on needs the same access as installing an add-on, because it starts every add-on already in the folder.

To start a server with all add-ons off, whatever the setting says, pass `--no-addons` or set `T3CODE_ADDONS_OFF=1`. Use this to recover when an add-on breaks the app.

## Install an add-on

- **Paste it.** Open **Settings → Add-ons**, choose **Install**, and paste the code. Read the warning, then confirm. T3 Code loads the code first and saves it only if it loads. Installing needs terminal access, so a client without it cannot install.
- **Drop a file.** Save the file as `<id>.ts` in the `addons` folder of the server's state directory (`<state dir>/addons`, by default `~/.t3/userdata/addons/`). The file name is the add-on's id: lowercase letters, digits, and `-`, starting with a letter or digit.

The list under **Settings → Add-ons** shows each add-on's name, description, state, and what it contributes. Use it to view or copy an add-on's source, open its settings, and read its log.

## Manage add-ons

- **Disable and enable.** A disabled add-on stays on disk and contributes nothing. Its CSS goes away at once.
- **Remove.** Removing deletes the file. Choose whether to delete the add-on's stored data and settings too.
- **Edit.** Saving the file on disk reloads the add-on. You can also paste new source in **Settings → Add-ons**.
- **Errors.** If an edit on disk has an error, the previous working version keeps running. The list shows the error and its line. Fix the file and save again. If pasted source has an error, T3 Code refuses it and changes nothing.
- **Logs.** Each add-on has a log of its recent messages and errors, under **Settings → Add-ons**.

If a row, op, or hook throws or runs too long, only that part fails. The row shows an error, or the command reports a failure. The rest of the add-on and the rest of the app keep working. One case is different: a row, CSS, props, or command `input` function that never returns blocks the server, because T3 Code cannot interrupt synchronous code. Keep those functions short and free of loops that can run forever.

### From the command line

These commands work on the files directly, so they work when the server is not running. A running server applies an enable or disable at once.

```sh
t3 addons list
t3 addons enable <id>
t3 addons disable <id>
t3 addons remove <id> [--delete-data]
```

## Writing an add-on

An add-on file has no imports. It is one default export. `T3` and `Schema` are available everywhere in the file.

```ts
export default T3.addon({
  id: "my-addon",
  name: "My add-on",
  // settings, ops, ui, triggers: add only the sections you need
});
```

For editor completion, T3 Code writes `t3-addons.d.ts` into the add-ons folder. To have an agent write an add-on for you, copy the [`t3-addons` skill](https://github.com/K1erans/Winograd/blob/main/skills/t3-addons/SKILL.md) into your agent's skills folder and describe what you want.

### Settings and CSS

Settings appear as a form under the add-on. The CSS function runs again whenever a setting changes.

```ts
export default T3.addon({
  id: "compact-workspace",
  name: "Compact workspace",
  settings: {
    radius: { kind: "number", label: "Corner radius (px)", min: 0, max: 20, default: 6 },
  },
  ui: {
    settingsPage: { kind: "form" },
    css: ({ settings }) => `
      [data-thread-details] { border-radius: ${settings.radius}px; }
    `,
  },
});
```

Setting fields can be `text`, `number`, `boolean`, `select`, or `secret`. A secret is saved on the server and never shown again. An add-on that declares settings but no `settingsPage` still gets this form. Changing a setting needs the same access as installing an add-on.

### An op and a row

An op is a named action that runs on the server. A row shows a value on the thread details card. A row button can copy text, show a toast, open a view or link, or call an op. Rows appear in the card's show and hide menu and can be reordered like built-in rows.

```ts
export default T3.addon({
  id: "turns",
  name: "Turns",
  ops: {
    count: {
      access: "read",
      run: async (ctx) => (await ctx.threads.list({ activeOnly: true })).length,
    },
  },
  ui: {
    threadDetails: [
      {
        id: "turns",
        label: "Turns",
        row: ({ thread }) => ({
          value: `${thread.turnCount} turns`,
          tone: "muted",
          actions: [
            { label: "Copy ID", effect: { kind: "copy", text: thread.id } },
            {
              label: "Count active",
              op: "count",
              onSuccess: (n) => ({ kind: "toast", message: `${n} active threads` }),
            },
          ],
        }),
      },
    ],
  },
});
```

An op marked `read` needs the same access as reading threads. An op marked `write` is refused for read-only clients and for agents below the matching permission mode. To let agents call an op, add `mcp: { description: "..." }`. The agent sees a tool named `addon_<id>_<op>`, with `-` in the id written as `_`. T3 Code skips a tool whose name is longer than 64 characters, so keep ids and op names short.

### A view

A view is a page of your own HTML. It can show in the right panel for the current thread, or as its own page. The page runs in a sandbox and talks to the app through `window.winograd`.

```ts
export default T3.addon({
  id: "notes",
  name: "Notes",
  ui: {
    views: [
      {
        id: "notes",
        title: "Notes",
        scope: "thread",
        slot: "right-panel",
        props: ({ thread }) => ({ title: thread.title }),
        html: `<!doctype html>
          <h3 id="t"></h3>
          <script>
            winograd.onProps((props) => {
              document.getElementById("t").textContent = props.title;
            });
          </script>`,
      },
    ],
  },
});
```

The view receives the theme's colors and fonts as CSS variables. It can call your ops with `winograd.op(name, input)`.

A view has limits:

- It has no network access. Fetch data in an op and pass it to the view as props.
- At most 16 `winograd.op` calls run at once. More are rejected until some finish.
- `winograd.openExternal` and `winograd.copy` work only after a click inside the view, once per click.

### A command

A command appears in the command palette under the add-on's name and runs an op. If its `input` function returns `null`, the command is hidden. A thread command's `input` gets the thread; a global command's (`scope: "global"`) takes no arguments.

```ts
export default T3.addon({
  id: "branch-check",
  name: "Branch check",
  ops: {
    show: { access: "read", run: async (_ctx, { branch }) => ({ branch }) },
  },
  ui: {
    commands: [
      {
        id: "show",
        title: "Branch check: show branch",
        scope: "thread",
        op: "show",
        input: (thread) => (thread.branch ? { branch: thread.branch } : null),
        onSuccess: (data) => ({ kind: "toast", message: `On ${data.branch}` }),
      },
    ],
  },
});
```

On the desktop app, `ui.desktopMenu` adds menu items that call ops the same way.

### A schedule and a hook

A schedule runs on an interval (`every`, at least `"10s"`) or a cron expression (`cron`), never both. A hook reacts to thread events. A `beforeTurnSend` hook can allow, rewrite, or block a turn before it is sent. When a hook blocks a turn, T3 Code shows the reason when you send. When it rewrites a turn or runs out of time, a notice names the add-on.

`beforeTurnSend` sees the messages that people and agents send: the composer, edits to queued messages, an agent's message sent through MCP, and the first message of a launched thread. It does not see messages from scheduled tasks, workflows, or guests.

```ts
export default T3.addon({
  id: "main-guard",
  name: "Main guard",
  triggers: {
    schedules: [
      {
        id: "heartbeat",
        when: { every: "10m" },
        run: async (ctx) => ctx.log.info("still running"),
      },
    ],
    hooks: {
      onEvent: async (ctx, event) => {
        if (event.kind === "turn.completed") {
          await ctx.desktop.notify({ title: "Turn finished", body: event.thread.title });
        }
      },
      beforeTurnSend: {
        timeout: "3s",
        run: (_ctx, turn) =>
          turn.thread.branch === "main"
            ? { action: "block", reason: "Use a worktree instead of sending turns on main." }
            : { action: "allow" },
      },
    },
  },
});
```

If `beforeTurnSend` takes longer than its `timeout` (at most `"30s"`), T3 Code sends the turn anyway. Set `onTimeout: "block"` to stop it instead. If it throws or gives an answer other than allow, rewrite, or block, the turn is sent and the error goes to the add-on's log. Event hooks run in the background and cannot slow down or fail a turn. Add-ons load in the background when the server starts, so a `beforeTurnSend` guard is not in force until its add-on has loaded.

### A provider

An add-on can add a model provider. It shows up next to the built-in providers, and each message sent to it runs your `sendTurn`.

```ts
export default T3.addon({
  id: "echo",
  name: "Echo",
  triggers: {
    providers: [
      {
        id: "echo",
        label: "Echo",
        runtimeEnforcement: "client-boundary", // or "native" if your backend enforces modes itself
        createAdapter: (ctx) => ({
          models: [{ id: "echo-1", label: "Echo 1" }], // optional
          sendTurn: async (turn, emit) => {
            // turn: { threadId, text, model, runtimeMode, maxRuntimeMode?, cwd, signal }
            emit(`You said: ${turn.text}`);
          },
        }),
      },
    ],
  },
});
```

Call `emit` to stream reply text and resolve when the reply is done. Throw to fail the turn; the error is shown. `turn.signal` aborts when the user stops the turn. The provider gets only the new message's text, not the conversation history. If `createAdapter` throws, the provider is listed as unavailable with the reason.

When an administrator's managed policy limits which providers can run, add-on providers are blocked. Runtime-mode limits from a managed policy apply to them as to built-in providers.

## Limits

- An add-on is one file. There is no folder form and no `npm install`.
- Add-ons add to the places listed above and restyle the app with CSS. They cannot change existing screens in other ways.
- Add-on views and rows do not appear in the mobile apps yet. Agents started from a phone can still call add-on tools, because those run on the server.
