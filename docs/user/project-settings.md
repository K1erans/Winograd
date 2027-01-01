# Settings and project overrides

T3 Code separates **device preferences** (saved locally per browser/device, like Appearance and Confirmations) from **server settings** (stored on each environment, like Threads, Worktrees, and Source control).

## Scope and inheritance

Use the **"Applying settings for …"** selector at the top of Settings (web/desktop) or the header filter (mobile) to choose which **environment(s)** and **project** you are editing:

- **All environments**: Bulk-edits every currently connected environment (offline environments keep their values). Controls show **Mixed** where environments disagree. A model is saved only on the environments that have it.
- **Project scope**: Creates a project override for that setting without changing environment defaults. Settings that cannot be overridden appear read-only.
- **Inheritance order**: `Project override` → `Environment setting` → `t3.json` in the repo → `Built-in default`. Leave a setting on **Inherit** to defer to the next tier.
- Click the **layers icon** beside a server setting to inspect its inheritance chain, jump to overriding projects, or **Reset all** back to the environment default.
- Where environments disagree, the same menu groups them by value. **Apply to all** copies a group's value to every other connected environment.
- **Per-project providers**: With a project selected in **Settings → Providers**, toggling a provider enables or disables it for that project only (in either direction). Running turns finish; no new turns start on a disabled provider.
- **Per-project skills**: With a project selected in **Settings → Skills**, each skill is **Inherit**, **On**, or **Off** for that project only. **Inherit** follows the machine's choice, so you can always go back.

## Work across machines

With **Project grouping** enabled, **Projects** on web and desktop shows matching repositories together. Open a card to see the threads from each machine. Choose a machine beside **Threads** to filter the list, or choose **All environments** to see them together again.

Use **Run on** to choose the checkout for new threads. Its path appears beside the selector. Instructions, context, and new sub-projects belong to that checkout. Filtering the thread list leaves this choice alone.

## Pin and archive projects

- **Pin**: Pinned projects sort first in project pickers, the command palette, the sidebar filter, and mobile (`mod+shift+p` on a highlighted row, or **Settings → Projects**). A pinned sub-project shows in **Pinned** on its own, with its path, and not under its parent.
- **Archive**: Archive finished projects in **Settings → Projects** (mobile: **Settings → Projects → Organize**). Archived projects leave pickers while keeping their threads, settings, and files; unarchive anytime from Settings.
- Pinning or archiving a project that exists on multiple machines requires all of those machines to be connected.

## Nest projects

A project can sit inside another project, to any depth. "College" can hold "CO510" and "CO520", and "CO510" can hold "Assignment 2". A project with sub-projects is still a full project: you can start threads in it. The sidebar shows nested projects as a tree. Click a parent's header to fold or unfold it, and T3 Code remembers that on this device. Nesting needs an up-to-date server.

To nest a project, use any of these:

- **Drag** a project in the sidebar onto another project.
- Choose **Move into…** from a project's menu and pick the project to move it into.
- Choose **New sub-project** from a parent's menu, name it, and T3 Code creates it inside.

To lift a sub-project out, drag it onto **Move to top level** at the top of the project list, or choose **Move out of** the parent from its menu. T3 Code refuses a move into the project itself, into one of its own sub-projects, or into an archived project. [Chats](./thread-sidebar.md#start-a-chat) can't be nested, and nothing can be nested inside it.

On web and desktop, the sidebar’s **Projects** filter lists top-level projects. Choose a parent to see its sub-projects in the sidebar, including folders with no threads yet. When starting a thread, you can still pick a sub-project directly by its path, such as **College / CO510**.

### A parent's page

A parent's page has a **Sub-projects** section with a card for each sub-project, and a **New sub-project** button. The **Projects** page lists only top-level projects, but searching it finds sub-projects too. A sub-project's page shows its path above the title, and each project in the path links to its own page.

The thread list on a parent's page includes its sub-projects' threads, each tagged with its sub-project's path. Turn off **Include sub-projects** to list only the parent's own threads. The switch is remembered on this device.

### What a parent passes down

- **Instructions**: Instructions set on a parent apply to every project inside it. A sub-project's own instructions are added on top and win where they disagree.
- **Context**: A thread can read the context of its own project and of every project above it. Context added to a sub-project stays in that sub-project and the projects inside it. A parent's threads can't read it.

### Archive and delete

- **Archive**: Archiving a parent archives everything inside it. Unarchiving the parent brings back only what that archive took. Sub-projects you archived earlier stay archived.
- **Unarchive a sub-project**: If its parent is archived, T3 Code asks you to unarchive the parent first, or move the sub-project out.
- **Delete**: You can't delete a project that has sub-projects, archived ones included. Move or delete the sub-projects first.

### Folders on disk

Nesting never moves a folder. A project you nest keeps its folder, so open editors, worktrees, and remotes keep working, and the sidebar tree can differ from the folder tree on disk. A project you create with **New sub-project** gets a new folder inside its parent's folder. If the parent is a Git repository, T3 Code adds that folder to the repository's local exclude list, so the parent's status stays clean. It does not change any committed ignore file.

## Ask before New starts a coding task

The first time a message from **New** would start a coding task in a project, the new thread waits for you to confirm it (see [Where New starts](./chat-routing.md#the-first-coding-task-in-a-project)). With a project selected in **Applying settings for …**, **Coding confirmation** shows **Not confirmed**, **Confirmed**, or **Confirmed for some checkouts**. Click **Reset** to be asked again on the next one.

## Project icons and multi-repo projects

- **Icons**: In **Settings → Projects**, set an icon, emoji, monogram, or image (applies across checkouts). Without one, T3 Code generates a two-character monogram (or single CJK character) from the project name.
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).

## Worktree settings

Configure worktrees in **Settings → Worktrees** (environment default or project override):

- **Projects inside another repository**: A project folder that sits inside a repository without being committed to it can't start a worktree; T3 Code names that repository's root instead of checking out the whole parent tree. Add the repository root as the project, or run `git init` in the folder and create an initial commit.

- **Branch naming**: Choose a static prefix (default `t3/`), model-selected semantic prefix (`feat/`, `fix/`), or custom instructions. With a static prefix, a thread or task that already has a title gets its branch name from that title. Falls back to the temporary branch name if generation fails or collides.
- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `t3.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `t3.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `D:\worktrees` or `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout**: Enable **Settings → Worktrees → Fast worktree checkout** (under **Advanced** on web and desktop) to start new threads sooner. On Windows and Linux, the worktree is prepared while you type the first message, and deleted after five minutes if you don’t send. On a Mac (Git 2.42+), new worktrees are cloned via APFS copy-on-write from a local cache, except for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Storage cleanup

Enable automatic cleanup in **Settings → Worktrees → Cleanup** (off by default; runs on startup, on change, and hourly). Projects can set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

- **Triggers**: Inactive days, days after settlement (`0` = next cleanup), merged PRs (including GitHub squash/rebase merges into the default branch), or settled/archived threads with no commits beyond the default branch.
- **Safety**: Active sessions and shared worktrees are never removed. **Keep worktrees with local changes** defaults to **Uncommitted changes** (protects tracked edits and untracked files; removes ignored files like `.env`/build output). Choose **Any local files** (also protects ignored files except `node_modules`) or **Edited tracked files** (protects tracked edits only).
- **Kept worktrees**: When a worktree is due but stays for its local changes, cleanup still deletes what can be reinstalled or rebuilt: Git-ignored `node_modules` folders, and Git-ignored folders that the tool that made them tagged as a cache with `CACHEDIR.TAG` (such as Cargo's `target`). Every other file stays, including `.env`. With **Any local files**, only `node_modules` goes. An ignore rule must name the folder itself: a rule for its contents, such as `node_modules/*`, does not count. Folders that contain a Git repository stay, and so do installs that would free under 50 MB, such as pnpm packages that share disk space with the pnpm store. The thread shows a notice. Your setup script does not run again, so reinstall before you continue.
- **Continuing a cleaned-up thread**: Your next message recreates its worktrees, each on the branch or commit it had checked out. A [custom worktree layout](./multi-repo-projects.md#custom-worktree-layout) rebuilds them all on the thread's branch.
- **Delete with deleted threads**: Enable **Delete worktrees with deleted threads** to automatically clean up safe worktrees once their last thread is deleted.
- **Chat folders**: Inactive and settled rules also apply to the folders of [chats](./thread-sidebar.md#start-a-chat) (skipped if they contain a Git repo or enabled scheduled task). Because chat files aren't in Git, deleted files cannot be recovered.
- **Manual run**: Click **Delete now** in **Settings → Maintenance → Cleanup** to run rules immediately and inspect what was removed, kept, or orphaned (untracked folders are listed but never auto-deleted).
- **Captures and logs**: Browser captures and rotated logs have separate machine-wide retention periods.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** to fast-forward clean default-branch checkouts from their configured upstream. Skips checkouts with local changes, untracked files, local commits, other branches, or no upstream.

## Scheduled tasks and webhooks

Create and manage scheduled tasks in **Settings → Scheduled tasks** (web, desktop, and mobile).

- **Schedules**: Recurring fixed-time schedules use the target environment's time zone. **Once** uses your local time zone (runs on reconnect if offline).
- **Destination**: Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. Deleting a target thread deletes tasks bound to it; archiving a target thread causes runs to fail (settle it instead).
- **Delivery** applies when runs continue a conversation in one thread. **Queue** waits for the current turn to finish. This is the default. Choose **Steer or start** to reach an agent that stays in one long turn. It sends the prompt to the active turn if the agent can accept it without interrupting work. It queues the prompt during approvals, questions, compaction, or a queue pause. Both modes start a turn if the thread is idle. Web and desktop show **Queued** while the prompt waits.
- **Quiet runs**: A successful run with no reply (for example, a check that found nothing) moves its thread to Settled without a completion alert, even if the thread was active. The thread stays if, for example, it is pinned, snoozed, has auto-settle turned off for that thread, watches a pull request, or waits on you or on work. If that changes later, the earlier check does not settle it. A thread that stays keeps an earlier result you have not opened marked **Done**. A reply, a failure, or a question works as usual.
- **Controls**: Edit, pause, resume, run now (except webhook tasks), or delete from the list.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). A public URL requires a [T3 Connect](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer T3 Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.
