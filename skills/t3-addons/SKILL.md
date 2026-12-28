---
name: t3-addons
description: Author, edit, and debug T3 Code add-ons (`<state dir>/addons/<id>.ts`). Use when asked to extend T3 Code at runtime with one TypeScript file: settings, server ops, agent (MCP) tools, thread details rows, sandboxed views, command palette entries, desktop menu items, CSS, schedules, event hooks, a turn guard, or a custom provider.
---

# T3 Code add-ons

An add-on is one TypeScript file the T3 Code server loads, watches, and hot-reloads. It adds settings, server ops, UI, and triggers to that environment. No rebuild and no restart.

Add-on server code is trusted like the OS user. The user installs it knowingly. Add-on UI is not trusted: rows and forms are drawn by the app from data, CSS is sanitized, and custom HTML runs in a sandboxed iframe.

## Quick start

Add-ons are a Labs feature, off by default. If the Add-ons page says they are off, ask the user to turn on Settings → Labs → Add-ons. Do not edit their settings yourself. The switch needs the same access as installing an add-on (terminal operate), so a client without it cannot turn add-ons on.

Write the file as `<id>.ts` in the `addons` folder of the server's state directory (`<state dir>/addons`, by default `~/.t3/userdata/addons/`). The file name is the add-on id: `/^[a-z0-9][a-z0-9-]{0,62}$/`. The server reloads the file on save. Alternatively the user can paste the source into Settings → Add-ons.

The host writes `t3-addons.d.ts` into the same folder with types for the whole API. If the editor does not find `T3`, add `/// <reference path="./t3-addons.d.ts" />` as the first line.

```ts
export default T3.addon({
  id: "main-branch-guard",
  name: "Main Branch Guard",
  triggers: {
    hooks: {
      beforeTurnSend: {
        timeout: "3s",
        onTimeout: "allow",
        run: (_ctx, turn) =>
          turn.thread.branch === "main"
            ? { action: "block", reason: "Use a worktree instead of sending turns on main." }
            : { action: "allow" },
      },
    },
  },
});
```

## Rules

- Write no `import`. `T3` and `Schema` (Effect Schema) are globals. The file cannot bring its own `effect`. Use `fetch` and other platform globals for I/O.
- Use only erasable TypeScript (Node type stripping): no `enum`, `namespace`, or parameter properties.
- The default export is `T3.addon({...})`. Declare only the sections you need. `id` and `name` are required.
- Handlers are plain `async` functions. A returned Effect is also accepted. Ops return plain JSON data, never UI effects.
- `row`, `props`, `css`, and a command's or menu item's `input` are pure and synchronous. They read `{ thread, store, settings }` and return data. Never call `fetch` or `await` in them. A deadline cannot stop synchronous code, so a loop in one of them that never returns blocks the whole server. Keep them fast. Fetch in an op or a schedule, write the result with `ctx.store.set`, and let the row read it. A store write re-derives every row, view, and stylesheet that reads it.
- A schedule has `when: { every }` or `when: { cron }`, never both.
- Durations are strings: `"30s"`, `"5m"`, `"1h"`.
- Pass `ctx.signal` to `fetch` and long work. It aborts on reload, disable, remove, and shutdown.
- Never put a secret in a row, props, a log line, a toast, or an op result. Read secrets with `await ctx.secrets.get("key")` inside ops, schedules, and hooks only.
- Illegal shapes fail at load with a readable error: unknown op references, a schedule with both `every` and `cron`, a thread-scoped view in a global slot, duplicate ids.

## The API

### Definition

```ts
T3.addon({
  id, name, description?,
  settings?: Record<string, SettingField>,
  ops?: Record<string, Op>,
  ui?: { settingsPage?, css?, threadDetails?, views?, commands?, desktopMenu? },
  triggers?: { schedules?, hooks?: { onEvent?, beforeTurnSend? }, providers? },
})
```

### Settings

`settings` fields render as a native form when `ui.settingsPage` is `{ kind: "form" }`. An add-on with `settings` and no `settingsPage` gets the same native form. Values arrive parsed and typed as `ctx.settings` and as `settings` in `row`, `props`, and `css`.

| `kind`    | Fields besides `label`, `description?`                                   |
| --------- | ------------------------------------------------------------------------ |
| `text`    | `placeholder?`, `multiline?`, `default?`                                 |
| `number`  | `min?`, `max?`, `step?`, `default?`                                      |
| `boolean` | `default?`                                                               |
| `select`  | `options: string[]`, `default?`                                          |
| `secret`  | none. Stored in the secret store. Never reaches a client, row, or props. |

`ui.settingsPage` is `{ kind: "form" }` or `{ kind: "iframe", html }`, never both. An iframe settings page receives `{ settings }` as props and cannot write settings, so it is read-only. Use the form when people must set a value or a secret. Changing a setting needs the same access as installing an add-on (terminal operate).

### Ops

```ts
ops: {
  recheck: {
    access: "read" | "write",
    input: Schema.Struct({ branch: Schema.String }),   // optional; a plain JSON Schema also works
    mcp: { description: "Force-refresh deploy status for a git branch" }, // optional
    run: async (ctx, input) => data,                   // plain JSON
  },
}
```

- The host parses `input` against the schema before `run`. Omit it for zero-argument ops.
- `access` is checked on the server on every call. A `write` op is refused for clients and agents without write access, and an agent never exceeds its runtime-mode ceiling.
- With `mcp`, the op is an agent tool named `addon_<id with - replaced by _>_<op>`. For add-on `deploy-watcher` and op `recheck` the tool is `addon_deploy_watcher_recheck`. If two ids normalise to the same name, the later id gets no tools. A tool name over 64 characters is skipped, because common MCP clients reject it. Keep the id and op names short. Write `mcp.description` for a model: say what the tool does and what it returns.
- The same op serves row buttons, commands, desktop menu items, view calls, schedules, and MCP tools.

### `ctx`

| Member            | Use                                                                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.settings`    | Parsed, typed settings.                                                                                                                                                                                                                     |
| `ctx.secrets.get` | `await ctx.secrets.get("apiKey")`. Server only.                                                                                                                                                                                             |
| `ctx.store`       | `get(key)` is synchronous and in memory. `set(key, value, { persist?, ttl? })`, `delete(key)`, `list()`. `persist` defaults to true. `ttl` is a duration string.                                                                            |
| `ctx.threads`     | `get(id)`, `list({ activeOnly?, projectId? })`, `getDiff(threadId)`, `sendMessage(threadId, text)`, `launch({ projectId, prompt, title? })`.                                                                                                |
| `ctx.projects`    | `list()`, `get(id)`.                                                                                                                                                                                                                        |
| `ctx.desktop`     | `notify({ title, body?, threadId? })`, `setTrayBadge(count \| null)`, `openWindow({ threadId?, viewId? })`, `isAvailable()`. Each call returns `{ delivered: true }` or `{ delivered: false, reason: "no-desktop-host" }` and never throws. |
| `ctx.log`         | `info`, `warn`, `error`. Lines appear in Settings → Add-ons.                                                                                                                                                                                |
| `ctx.signal`      | `AbortSignal`.                                                                                                                                                                                                                              |

A thread has `id`, `title`, `projectId`, `projectName`, `branch`, `worktreePath`, `status` (`idle`, `running`, `waiting`, `error`), `settled`, `archived`, `createdAt`, `updatedAt`, `lastActivityAt`, `turnCount`. A project has `id`, `name`, `path`.

### UI: CSS

```ts
ui: {
  css: ({ settings, store }) => `[data-thread-details] { border-radius: ${settings.radius}px; }`;
}
```

The CSS passes the same sanitizer as theme CSS. A `url()` fetch is stripped. It applies after the theme and disappears when the add-on is disabled.

### UI: thread details rows

```ts
threadDetails: [
  {
    id: "deploy",
    label: "Deploy",
    row: ({ thread, store, settings }) => row | null, // null hides the row for this thread
  },
];
```

A row is `{ value, subtext?, icon?, tone?, link?, actions? }`.

- `tone`: `default`, `muted`, `success`, `warning`, `danger`.
- `icon`: `activity`, `alert-triangle`, `check`, `clock`, `cpu`, `database`, `eye`, `git-branch`, `git-pull-request`, `globe`, `hash`, `info`, `link`, `rocket`, `star`, `tag`, `terminal`, `user`, `x`, `zap`.
- `link`: an `http` or `https` URL.
- An action is `{ label, effect }` (client only) or `{ label, op, input?, onSuccess? }`.
- `onSuccess(data)` runs on the server and returns an effect, so `data` is the op's return value.

Effects: `{ kind: "copy", text }`, `{ kind: "toast", message, tone?: "info" | "success" | "error" }`, `{ kind: "openView", viewId }`, `{ kind: "openExternal", url }` (`http` or `https` only).

Rows run only for threads a client is showing. Keep `row` cheap.

### UI: views

```ts
views: [
  {
    id: "logs",
    title: "Deploy Logs",
    scope: "thread",
    slot: "right-panel", // "global" pairs with slot "page"
    props: ({ thread, store, settings }) => json, // global scope gets { store, settings }
    html: `<!doctype html>...`,
  },
];
```

`html` runs in an opaque-origin sandboxed iframe with no access to the app. Inside it, `window.winograd` provides:

- `winograd.onProps(fn)`: called with each new props snapshot.
- `await winograd.op(name, input)`: call an op, get its data.
- `await winograd.getContext()`: `{ addonId, viewId, slot, threadId?, projectId?, theme, isDesktop }`.
- `winograd.toast(msg)`, `winograd.copy(text)`, `winograd.openExternal(url)` (needs a user gesture).
- A view has no network access. Fetch in an op and pass the result through `props`.
- At most 16 calls to `winograd.op` run at once. A 17th is rejected with "Too many ops are running."
- `winograd.openExternal` and `winograd.copy` need a click inside the view and allow one call per click. Without one they do nothing.
- Theme variables `--background`, `--foreground`, `--muted`, `--border`, `--accent`, `--font-sans`, `--font-mono` are set. Use them so the view matches light, dark, and custom themes.

### UI: commands and desktop menu

```ts
commands: [{ id, title, scope: "thread", op, input?: (thread) => input | null, onSuccess?: (data) => effect }]
desktopMenu: [{ id, label, scope: "thread", op, input?: (thread) => input | null }]
```

With `scope: "global"`, `input` takes no arguments: `input?: () => input | null`.

When `input` returns `null`, the command or menu item is hidden (for that thread, in thread scope). The server resolves `input`, runs the op, and returns the data and effect.

### Triggers: schedules

```ts
schedules: [
  {
    id: "poll-deploys",
    when: { every: "5m" }, // at least "10s"; or { cron: "*/5 * * * *" }
    overlap: "skip", // "skip" (default) | "queue"
    timeout: "30s",
    run: async (ctx) => {},
  },
];
```

### Triggers: hooks

- `onEvent: async (ctx, event) => {}`. `event.kind` is `thread.created`, `turn.started`, `turn.completed` (with `status`: `completed`, `failed`, or `interrupted`), `thread.settled`, or `worktree.created`. Events carry `thread` (and `turnId`, or `path` and `branch`). Observers run out of band and cannot affect a turn.
- `beforeTurnSend: { timeout?, onTimeout?: "allow" | "block", run: (ctx, turn) => decision }`. `timeout` is at most `"30s"`. `turn` is `{ thread, prompt }`. The decision is `{ action: "allow" }`, `{ action: "rewrite", prompt }`, or `{ action: "block", reason }`. Several add-ons compose in id order. The first block stops the turn and rewrites chain. A guard can never raise a thread's runtime mode or bypass managed policy. The hook sees messages that people and agents send: the composer, queued edits, an agent's MCP send, and the first message of a launched thread. It does not see scheduled tasks, workflow messages, or guest messages. The user sees which add-on blocked a turn.

### Triggers: providers

```ts
providers: [
  {
    id: "echo",
    label: "Echo",
    runtimeEnforcement: "client-boundary", // or "native" if your backend enforces modes itself
    createAdapter: (ctx) => ({
      models: [{ id: "echo-1", label: "Echo 1" }], // optional; defaults to one model, "default"
      // Called once per user message. emit(text) streams reply text; resolve when done.
      // Throw to fail the turn (the message is shown). turn.signal aborts on Stop.
      sendTurn: async (turn, emit) => {
        // turn: { threadId, text, model, runtimeMode, maxRuntimeMode?, cwd, signal }
        emit(`You said: ${turn.text}`);
      },
    }),
  },
];
```

- `createAdapter` runs when the provider is built (startup, reload, enable). If it throws or returns no `sendTurn`, the provider is listed as unavailable with the reason.
- The provider gets only the new message's text, not the conversation history. It has no steering, rollback, fork, approvals, or snapshots.
- Runtime ceilings apply as for built-in providers: turns above an administrator's `maxRuntimeMode` never reach the add-on.
- When a managed policy sets a provider allow-list, add-on providers are blocked (listed as unavailable with the policy's reason).

## Failure behaviour and deadlines

Every asynchronous call into add-on code runs under a deadline and is isolated. A throw or timeout degrades only that surface, logs to the add-on's log, and never fails the caller's request beyond it. Synchronous code has no deadline in practice: a `row`, `css`, `props`, or `input` that never returns blocks the server.

| Call                                        | Default deadline |
| ------------------------------------------- | ---------------- |
| `row`, `props`, `css`, `input`, `onSuccess` | 250 ms           |
| op `run`                                    | 30 s             |
| schedule `run`                              | 60 s             |
| `onEvent`                                   | 10 s             |
| `beforeTurnSend`                            | 3 s              |

- A throwing row shows an error row. The other rows and add-ons are untouched.
- An op that throws or times out returns an error to its caller (a toast, a failed command, an MCP tool error).
- A `beforeTurnSend` that hits its timeout follows `onTimeout`. The default is `allow`, so a hung add-on cannot stop the user from sending.
- A `beforeTurnSend` that throws, or answers anything but `allow`, `rewrite`, or `block`, allows the turn and logs an error.
- State per add-on is `active`, `disabled`, or `error` (`parse`, `load`, or `runtime`). A bad edit on disk keeps the last good version running and shows the error with its line. Pasting a bad source in Settings is refused and changes nothing.

## Workflow for the agent

1. Check that add-ons are on in Settings → Labs → Add-ons. If not, ask the user.
2. Write or edit `<id>.ts`. Save once per change.
3. Open Settings → Add-ons to see the state. For an `error` state, read the message and line, fix the file, and save again. `t3 addons list` also lists what is installed.
4. Read the add-on's log in Settings → Add-ons, or call `ctx.log.info` while debugging.
5. To turn an add-on off without deleting it: `t3 addons disable <id>` (a running server applies it at once). To stop all add-ons: start the server with `--no-addons` or `T3CODE_ADDONS_OFF=1`.

## Examples

### CSS and settings

```ts
export default T3.addon({
  id: "compact-workspace",
  name: "Compact Workspace",
  settings: {
    density: { kind: "select", label: "Density", options: ["cozy", "compact"], default: "compact" },
    radius: { kind: "number", label: "Corner radius (px)", min: 0, max: 20, default: 6 },
  },
  ui: {
    settingsPage: { kind: "form" },
    css: ({ settings }) => `
      [data-thread-details] {
        border-radius: ${settings.radius}px;
        --row-gap: ${settings.density === "compact" ? "2px" : "6px"};
      }
    `,
  },
});
```

### Row, view, op, tool, command, and schedule

```ts
export default T3.addon({
  id: "deploy-watcher",
  name: "Deploy Watcher",
  settings: {
    endpoint: { kind: "text", label: "Status API URL", default: "" },
    apiKey: { kind: "secret", label: "API Key" },
  },
  ops: {
    getStatus: {
      access: "read",
      mcp: { description: "Check deploy status for a git branch" },
      input: Schema.Struct({ branch: Schema.String }),
      run: async (ctx, { branch }) => ctx.store.get(`branch:${branch}`) ?? null,
    },
    recheck: {
      access: "write",
      mcp: { description: "Force-refresh deploy status for a git branch" },
      input: Schema.Struct({ branch: Schema.String }),
      run: async (ctx, { branch }) => {
        const res = await fetch(`${ctx.settings.endpoint}?branch=${encodeURIComponent(branch)}`, {
          headers: { Authorization: `Bearer ${await ctx.secrets.get("apiKey")}` },
          signal: ctx.signal,
        });
        const status = await res.json();
        await ctx.store.set(`branch:${branch}`, status, { persist: false, ttl: "5m" });
        return status;
      },
    },
  },
  ui: {
    settingsPage: { kind: "form" },
    threadDetails: [
      {
        id: "deploy",
        label: "Deploy",
        row: ({ thread, store }) => {
          const s = thread.branch ? store.get(`branch:${thread.branch}`) : undefined;
          return {
            value: s ? s.label : "Unknown",
            tone: s ? (s.ok ? "success" : "danger") : "muted",
            link: s?.url,
            actions: [
              { label: "Copy ID", effect: { kind: "copy", text: thread.id } },
              { label: "Logs", effect: { kind: "openView", viewId: "logs" } },
              ...(thread.branch
                ? [
                    {
                      label: "Recheck",
                      op: "recheck",
                      input: { branch: thread.branch },
                      onSuccess: (s) => ({ kind: "toast", message: `Deploy: ${s.label}` }),
                    },
                  ]
                : []),
            ],
          };
        },
      },
    ],
    views: [
      {
        id: "logs",
        title: "Deploy Logs",
        scope: "thread",
        slot: "right-panel",
        props: ({ thread, store }) => ({
          branch: thread.branch,
          status: thread.branch ? (store.get(`branch:${thread.branch}`) ?? null) : null,
        }),
        html: `<!doctype html>
          <pre id="out">Loading…</pre>
          <button id="btn">Recheck</button>
          <script>
            let current;
            winograd.onProps((props) => {
              current = props;
              document.getElementById("out").textContent = JSON.stringify(props, null, 2);
            });
            document.getElementById("btn").onclick = () =>
              winograd.op("recheck", { branch: current.branch });
          </script>`,
      },
    ],
    commands: [
      {
        id: "recheck",
        title: "Deploy Watcher: Recheck branch",
        scope: "thread",
        op: "recheck",
        input: (thread) => (thread.branch ? { branch: thread.branch } : null),
        onSuccess: (s) => ({ kind: "toast", message: `Deploy: ${s.label}` }),
      },
    ],
  },
  triggers: {
    schedules: [
      {
        id: "poll-deploys",
        when: { every: "5m" },
        overlap: "skip",
        timeout: "30s",
        run: async (ctx) => {
          for (const thread of await ctx.threads.list({ activeOnly: true })) {
            if (thread.branch) ctx.log.info(`would refresh ${thread.branch}`);
          }
        },
      },
    ],
    hooks: {
      onEvent: async (ctx, event) => {
        if (event.kind === "turn.completed" && event.status === "completed") {
          await ctx.desktop.notify({
            title: "Turn finished",
            body: event.thread.title,
            threadId: event.thread.id,
          });
        }
      },
    },
  },
});
```

### Turn guard

The Quick start example above is a complete turn guard. A `rewrite` decision looks like `{ action: "rewrite", prompt: `${turn.prompt}\n\nRun the tests first.` }`.
