# Add-ons

An add-on is one user-supplied TypeScript file that extends an environment. See the [glossary](./00_glossary.md#add-ons) for terms and the [user guide](../user/addons.md) for behaviour. This page records the decisions a maintainer would get wrong.

The one owner of loaded add-ons is [`AddonHost`](../../apps/server/src/addons/AddonHost.ts). The wire types are in [`addons.ts`](../../packages/contracts/src/addons.ts).

## No add-on code runs in the app origin

Server code is trusted like the OS user (see [SECURITY.md](../../SECURITY.md)). Everything a client shows is data or untrusted content.

- Native surfaces are data. Rows, forms, commands, and desktop menu items cross the wire as descriptors and the app draws them. Functions such as `onSuccess` and command `input` live in the add-on file, so the client sends "action N of row R was clicked" and the host runs them.
- CSS passes the theme sanitizer in [`themeCss.ts`](../../packages/shared/src/themeCss.ts) before it is applied.
- Custom HTML runs in [`AddonViewFrame.tsx`](../../apps/web/src/components/addons/AddonViewFrame.tsx). It renders its own `srcdoc` iframe, but takes the document link, the lockdown CSP, and the sandbox attributes (`allow-scripts allow-forms`, opaque origin) from the MCP App frame ([`McpAppFrame.tsx`](../../apps/web/src/components/chat/McpAppFrame.tsx)). Keep those three shared, so a fix to the sandbox reaches both frames.
- The desktop shell receives menu items, notifications, and badge counts as `AddonDesktopRequest` data. Never send it a function or a script, and never evaluate remote-supplied text in the main process or renderer.

Do not add a slot that injects add-on React components or script into an existing screen. That crosses this rule.

## One snapshot, thread projections only when shown

The host builds one `AddonSnapshot` per environment (catalog, sanitized CSS, settings forms, row, view, command, and menu descriptors) and pushes it to every client on `addons.subscribe`. It contains nothing that depends on a thread.

Per-thread output (row results, availability of thread-scoped commands, turn notices) goes through `addons.subscribeThread`, which a client opens only while that thread's details card or an add-on view is on screen. The host computes `row` and `props` for no thread nobody is showing. A projection per thread in the snapshot would cost every client the whole thread list on every store write. See [performance regressions](./16_performance-regressions.md) for the wire budgets.

When the setting is off, the kill switch is set, or nothing is installed, the host loads, watches, and pushes nothing beyond one empty snapshot.

## Access is checked on the server, per call

`addons.callOp` and `addons.runAction` pass at the `orchestration:read` middleware scope. The host then refuses a `write` op unless the caller holds `orchestration:operate`. The RPC table cannot express this, because the access level belongs to the op and the op is chosen at call time.

MCP tools registered from ops use the same check through [`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts), so an add-on cannot lift an agent above its runtime-mode ceiling. Install, update, remove, and enable need `terminal:operate`, the scope that already guards workflow definitions. Installing runs code.

## Add-on data stays out of orchestration

Store entries, settings values, and secrets never go into orchestration events, projections, or the event store. The store is an in-memory map mirrored to a per-add-on folder. Secrets go through the existing secret store and stay out of snapshots, props, and logs. Turn notices from `beforeTurnSend` are held in memory, at most five per thread.

The one add-on hook in the turn path is `beforeTurnSend`. It decides the prompt that is sent and never fails the turn: a timeout allows it by default.

## Reload replaces the whole add-on

A reload stops schedules, aborts `ctx.signal`, withdraws the old surfaces, and publishes the new ones together. There is no incremental registration API. A bad edit on disk keeps the last good version running with an error state, so a partial publish never exists. The shared loader in [`userModules.ts`](../../apps/server/src/userModules.ts) serves workflows and add-ons, and loads one module at a time.
