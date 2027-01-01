<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="Winograd logo" />
</p>

<h1 align="center">Winograd</h1>

<p align="center">Control plane for coding agents.</p>

<p align="center">
  <a href="./docs/README.md">Docs</a>
</p>

Winograd runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, Winograd can control it.

## What you get

- **Your subscriptions.** Winograd does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads.
- **Remote ready.** Run agents on any machine. Connect over your local network or Tailscale.
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here.

## Command line

The CLI command is `wino`. Run `wino` to start the server and open the web app.

## Sign in to an agent

Winograd needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

## License & Attribution

An unofficial derivative based on the MIT-licensed source code of T3 Code ([LICENSE](./LICENSE)). Winograd is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. See [TRADEMARK.md](./TRADEMARK.md).
