// Add-on sources the host tests load, and the real-app pass installs. The first three are the call
// sites settled for the authoring API, with the helpers they name defined so they load.

const compactWorkspace = `export default T3.addon({
  id: "compact-workspace",
  name: "Compact Workspace",

  settings: {
    density: { kind: "select", label: "Density", options: ["cozy", "compact"], default: "compact" },
    radius:  { kind: "number", label: "Corner radius (px)", min: 0, max: 20, default: 6 },
  },

  ui: {
    settingsPage: { kind: "form" },
    css: ({ settings }) => \`
      [data-thread-details] {
        border-radius: \${settings.radius}px;
        --row-gap: \${settings.density === "compact" ? "2px" : "6px"};
      }
    \`,
  },
});
`;

const deployWatcher = `interface DeployStatus {
  ok: boolean;
  label: string;
  url?: string;
}

const parseDeployStatus = (value: unknown): DeployStatus => {
  const body = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return {
    ok: body.ok === true,
    label: typeof body.label === "string" ? body.label : "Unknown",
    ...(typeof body.url === "string" ? { url: body.url } : {}),
  };
};

const refreshBranch = async (ctx: T3Addon.Context, branch: string) => {
  const res = await fetch(\`\${ctx.settings.endpoint}?branch=\${encodeURIComponent(branch)}\`, {
    headers: { Authorization: \`Bearer \${await ctx.secrets.get("apiKey")}\` },
    signal: ctx.signal,
  });
  const status = parseDeployStatus(await res.json());
  await ctx.store.set(\`branch:\${branch}\`, status, { persist: false, ttl: "5m" });
  return status;
};

export default T3.addon({
  id: "deploy-watcher",
  name: "Deploy Watcher",

  settings: {
    endpoint: { kind: "text", label: "Status API URL", default: "" },
    apiKey:   { kind: "secret", label: "API Key" },
  },

  ops: {
    getStatus: {
      access: "read",
      mcp: { description: "Check deploy status for a git branch" },
      input: Schema.Struct({ branch: Schema.String }),
      run: async (ctx, { branch }) => ctx.store.get<DeployStatus>(\`branch:\${branch}\`),
    },
    recheck: {
      access: "write",                       // RPC scope + McpToolAccess / runtimeModeCeiling
      mcp: { description: "Force-refresh deploy status for a git branch" }, // omit to keep off /mcp
      input: Schema.Struct({ branch: Schema.String }),                      // omit for zero-arg ops
      run: async (ctx, { branch }) => {
        const res = await fetch(\`\${ctx.settings.endpoint}?branch=\${encodeURIComponent(branch)}\`, {
          headers: { Authorization: \`Bearer \${await ctx.secrets.get("apiKey")}\` },
          signal: ctx.signal,
        });
        const status = parseDeployStatus(await res.json());
        await ctx.store.set(\`branch:\${branch}\`, status, { persist: false, ttl: "5m" });
        return status;                       // plain data, same for UI, MCP and schedules
      },
    },
  },

  ui: {
    settingsPage: { kind: "form" },          // or { kind: "iframe", html }
    threadDetails: [
      {
        id: "deploy",
        label: "Deploy",
        // pure and synchronous: thread + store + settings in, row or null out
        row: ({ thread, store }) => {
          const s = thread.branch ? store.get<DeployStatus>(\`branch:\${thread.branch}\`) : undefined;
          return {
            value: s ? s.label : "Unknown",
            tone: s ? (s.ok ? "success" : "danger") : "muted", // default | muted | success | warning | danger
            link: s?.url,
            actions: [
              { label: "Copy ID", effect: { kind: "copy", text: thread.id } },        // client only
              { label: "Logs", effect: { kind: "openView", viewId: "logs" } },
              ...(thread.branch
                ? [{
                    label: "Recheck",
                    op: "recheck" as const,
                    input: { branch: thread.branch },
                    onSuccess: (s: DeployStatus) => ({ kind: "toast" as const, message: \`Deploy: \${s.label}\` }),
                  }]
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
        scope: "thread",                     // "thread" -> props gets { thread, store, settings }
        slot: "right-panel",                 // "global" + "page" -> props gets { store, settings }
        props: ({ thread, store }) => ({
          branch: thread.branch,
          status: thread.branch ? store.get<DeployStatus>(\`branch:\${thread.branch}\`) ?? null : null,
        }),
        html: \`<!doctype html>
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
          </script>\`,
      },
    ],
    commands: [
      {
        id: "recheck",
        title: "Deploy Watcher: Recheck branch",
        scope: "thread",
        op: "recheck",
        input: (thread) => (thread.branch ? { branch: thread.branch } : null), // null hides the command
        onSuccess: (s) => ({ kind: "toast", message: \`Deploy: \${s.label}\` }),
      },
    ],
    desktopMenu: [
      { id: "recheck", label: "Recheck Deploy", scope: "thread", op: "recheck",
        input: (t) => (t.branch ? { branch: t.branch } : null) },
    ],
  },

  triggers: {
    schedules: [
      {
        id: "poll-deploys",
        when: { every: "5m" },               // or { cron: "*/5 * * * *" }, never both
        overlap: "skip",                     // "skip" | "queue", default "skip"
        timeout: "30s",
        run: async (ctx) => {
          for (const thread of await ctx.threads.list({ activeOnly: true })) {
            if (thread.branch) await refreshBranch(ctx, thread.branch);
          }
        },
      },
    ],
    hooks: {
      onEvent: async (ctx, event) => {
        // event.kind: thread.created | turn.started | turn.completed | thread.settled | worktree.created
        if (event.kind === "turn.completed" && event.status === "completed") {
          await ctx.desktop.notify({ title: "Turn finished", body: event.thread.title, threadId: event.thread.id });
        }
      },
    },
    providers: [
      // { id: "my-agent", label: "My Agent", runtimeEnforcement: "client-boundary", createAdapter: (ctx) => ... }
    ],
  },
});
`;

const mainBranchGuard = `export default T3.addon({
  id: "main-branch-guard",
  name: "Main Branch Guard",
  triggers: {
    hooks: {
      beforeTurnSend: {
        timeout: "3s",
        onTimeout: "allow",                  // "allow" | "block", default "allow"
        run: (_ctx, turn) =>
          turn.thread.branch === "main"
            ? { action: "block", reason: "Use a worktree instead of sending turns on main." }
            : { action: "allow" },           // or { action: "rewrite", prompt: "..." }
      },
    },
  },
});
`;

const turns = `const since = (iso: string | null) => {
  if (iso === null) return "no activity yet";
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "active just now";
  if (minutes < 60) return \`last active \${minutes}m ago\`;
  return \`last active \${Math.round(minutes / 60)}h ago\`;
};

export default T3.addon({
  id: "turns",
  name: "Turns",
  description: "How many turns a thread has had, and when it was last active.",
  ui: {
    threadDetails: [
      {
        id: "turns",
        label: "Turns",
        row: ({ thread }) => ({
          value: \`\${thread.turnCount} \${thread.turnCount === 1 ? "turn" : "turns"}\`,
          subtext: since(thread.lastActivityAt),
          icon: "hash",
          tone: "default",
          actions: [{ label: "Copy thread id", effect: { kind: "copy", text: thread.id } }],
        }),
      },
    ],
  },
});
`;

/** A file the TypeScript parser turns down; it stands in for a bad edit of any add-on. */
const syntaxError = `export default T3.addon({
  id: "syntax-error",
  name: "Syntax Error",
  ui: { css: () => "a { color: red; }" ,
});
`;

const throwingRow = `export default T3.addon({
  id: "throwing-row",
  name: "Throwing Row",
  ui: {
    threadDetails: [
      { id: "broken", label: "Broken", row: () => { throw new Error("row exploded"); } },
      { id: "fine", label: "Fine", row: ({ thread }) => ({ value: thread.title }) },
    ],
  },
});
`;

const hangingGuard = `export default T3.addon({
  id: "hanging-guard",
  name: "Hanging Guard",
  triggers: {
    hooks: {
      beforeTurnSend: { run: () => new Promise(() => {}) },
    },
  },
});
`;

const remoteCss = `export default T3.addon({
  id: "remote-css",
  name: "Remote CSS",
  ui: {
    css: () => \`
      body { color: rebeccapurple; }
      .card { background-image: url(https://example.com/track.png); }
    \`,
  },
});
`;

const writeOp = `export default T3.addon({
  id: "write-op",
  name: "Write Op",
  ops: {
    count: { access: "read", run: (ctx) => ctx.store.get("count") ?? 0 },
    bump: {
      access: "write",
      run: async (ctx) => {
        const next = (ctx.store.get<number>("count") ?? 0) + 1;
        await ctx.store.set("count", next);
        return next;
      },
    },
  },
});
`;

/** By add-on id. */
export const ADDON_FIXTURES = {
  "compact-workspace": compactWorkspace,
  "deploy-watcher": deployWatcher,
  "main-branch-guard": mainBranchGuard,
  turns,
  "syntax-error": syntaxError,
  "throwing-row": throwingRow,
  "hanging-guard": hangingGuard,
  "remote-css": remoteCss,
  "write-op": writeOp,
} as const;
