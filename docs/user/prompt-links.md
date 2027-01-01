# Prompt links

A prompt link opens T3 Code with a prefilled draft—useful for sharing prompts or adding one-click fixes in pull request comments.

Links **never** auto-send or change your permission mode, branch, or worktree. They only open a draft for you to review and send.

## Create a link

- **By hand** (URL-encode the prompt, e.g. with `encodeURIComponent`). The `t3code://` links open the Winograd desktop app:

```text
t3code://new?prompt=Rate%20my%20swearing
t3code://new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
t3code://new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

- **From the composer or a sent message**: Winograd ships no hosted web app, so **Copy prompt link** appears only in a build that sets `VITE_HOSTED_APP_URL` to a web app its builder hosts. Such links look like `https://<your-host>/new?prompt=…`.

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | Repository: `owner/name` on GitHub, or a repository URL.          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | Pull request: `owner/name/123` on GitHub, or a pull request URL.  |

## How links open

A `t3code://` link opens the desktop app directly. A link on a builder-hosted web app asks whether to use the desktop/mobile app, the current browser, or the download page (**Remember my choice** skips this next time). If links always open the app, clear **Remember my choice** on that page to be asked again. Reloading the page or going back to it doesn't open the app a second time; use the button on the page.

- **No `repo`**: Opens a chat draft on your last-used machine.
- **`repo`**: Opens in your most recent project for that repo (or offers **Clone** / **Use without project**).
- **`provider` / `model`**: Applied if configured; otherwise falls back to your default with a notice.
- **`pr`**: Opens the thread linked to that PR, or prepares a new worktree draft on the PR branch after you confirm checkout.
- **Thread prompt link** (`t3code://threads/<environment>/<thread>?prompt=…`): Prefills that thread's composer (asks before overwriting an existing draft).

`repo` and `pr` URLs work on any source control host T3 Code supports, such as GitLab or Bitbucket Cloud. Links to other hosts are refused, and a repository off GitHub is always shown with its host.

T3 Code strips invisible characters (such as zero-width and hidden tag characters) and warns you if a prompt contained them.

## Share a thread

**Copy thread** copies a `t3-thread://v2/<environment>/<thread>` link that pastes into any composer as a thread chip. (A build with a hosted web app copies an `https://<your-host>/threads/<environment>/<thread>` link instead.) Only someone connected to the machine running that thread can view it.
