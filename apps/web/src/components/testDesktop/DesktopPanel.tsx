import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { desktopHostLabel, deviceDesktopLabels } from "@t3tools/client-runtime/test-desktop/mobile";
import { DeviceDesktop } from "./DeviceDesktop";
import { randomUUID } from "~/lib/utils";
import { useAtomValue } from "@effect/atom-react";
import { createDesktopEnvironmentAtoms } from "@t3tools/client-runtime/state/desktop";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type DesktopAction,
  type DesktopCommandResult,
  type DesktopLaunch,
  type DesktopSession,
  type DesktopState,
  type ProjectScript,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { Predicate } from "effect";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronLeft, Layers, Monitor, Play, Plus, X } from "lucide-react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useState, useRef } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { requestConfirmDialog } from "~/confirmDialog";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useProjects, useQuietThreadShell, useVisibleThreadShells } from "~/state/entities";
import { useEnvironment, useEnvironments } from "~/state/environments";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { DesktopScreen, type AttachFile } from "./DesktopScreen";

const desktops = createDesktopEnvironmentAtoms(connectionAtomRuntime);

type Run = (action: DesktopAction) => Promise<DesktopCommandResult | null>;

type Props = { threadRef: ScopedThreadRef; visible: boolean; onAttachFile: AttachFile | undefined };

export default function DesktopPanel(props: Props) {
  const [target, setTarget] = useState(props.threadRef);
  const environment = useEnvironment(target.environmentId);
  const thread = useQuietThreadShell(target);
  const projects = useProjects();

  const project = projects.find(
    (p) => p.environmentId === target.environmentId && p.id === thread?.projectId,
  );

  const settings = useEnvironmentSettings(target.environmentId);
  const allowed = useAtomValue(desktops.command.permissionAtom(target.environmentId));
  const readFiles = useEnvironmentScope(target.environmentId, AuthFilesystemReadScope);
  const readThreads = useEnvironmentScope(target.environmentId, AuthOrchestrationReadScope);
  const compatible = environment?.serverConfig?.environment.capabilities.testDesktop === true;
  const platform = environment?.serverConfig?.environment.platform.os;
  const permitted = allowed && readFiles && readThreads;
  const [device, setDevice] = useState(false);
  const labels = deviceDesktopLabels(useMessages());
  const [picking, setPicking] = useState(false);
  const [captures, setCaptures] = useState<readonly string[]>([]);

  const onCapture = useStableCallback((id: string, active: boolean) => {
    setCaptures((current) => (active ? [...current, id] : current.filter((item) => item !== id)));
  });

  const reviewing = captures.length > 0;
  const gt = useGT();

  return (
    <div className="flex size-full min-h-0 flex-col gap-2 overflow-hidden bg-background text-xs">
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        <Monitor className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">
            {environment?.label ?? target.environmentId}
            {device ? null : " · Linux"}
          </p>
          <p className="truncate text-muted-foreground">
            {project?.title} · {thread?.worktreePath ?? project?.workspaceRoot}
          </p>
        </div>
        <Button
          variant="outline"
          size="compact"
          disabled={reviewing}
          onClick={() => setPicking(!picking)}
        >
          {picking ? gt`Cancel` : gt`Choose host`}
        </Button>
      </div>
      <div className="flex flex-wrap gap-1 px-3">
        <Button
          variant={device ? "ghost" : "secondary"}
          size="compact"
          aria-pressed={!device}
          onClick={() => setDevice(false)}
        >
          {labels.virtual}
        </Button>
        <Button
          variant={device ? "secondary" : "ghost"}
          size="compact"
          aria-pressed={device}
          disabled={reviewing}
          onClick={() => setDevice(true)}
        >
          {labels.device}
        </Button>
      </div>
      {picking && !reviewing ? (
        <HostPicker
          choose={(next) => {
            setTarget(next);
            setPicking(false);
          }}
        />
      ) : null}
      {!compatible || !project || !thread ? (
        <p className="px-3 text-muted-foreground">
          <T>Connect to a project on a host that supports desktops.</T>
        </p>
      ) : !permitted ? (
        <p className="px-3 text-muted-foreground">
          <T>This connection cannot manage desktops.</T>
        </p>
      ) : device ? (
        !picking &&
        props.visible &&
        (environment?.serverConfig?.environment.capabilities.deviceDesktop === true ? (
          <DeviceWorkspace
            key={scopedThreadKey(target)}
            threadRef={target}
            host={desktopHostLabel(environment.label, target.environmentId)}
          />
        ) : (
          <p className="px-3 text-muted-foreground">
            <T>Connect to a project on a host that supports desktops.</T>
          </p>
        ))
      ) : (
        <Workspace
          key={scopedThreadKey(target)}
          linux={platform === "linux"}
          visible={props.visible}
          reviewing={reviewing}
          onCapture={onCapture}
          onAttachFile={
            scopedThreadKey(props.threadRef) === scopedThreadKey(target)
              ? props.onAttachFile
              : undefined
          }
          threadRef={target}
          scripts={resolveProjectScripts(settings, project)}
        />
      )}
    </div>
  );
}

function HostPicker({ choose }: { choose: (ref: ScopedThreadRef) => void }) {
  const { environments } = useEnvironments();
  const projects = useProjects();
  const threads = useVisibleThreadShells();

  return (
    <div className="max-h-[45%] shrink-0 space-y-2 overflow-auto border-b px-3 pb-3">
      {environments.map((environment) => {
        const supported = environment.serverConfig?.environment.capabilities.testDesktop === true;

        const candidates = threads.filter(
          (t) => t.environmentId === environment.environmentId && !t.archivedAt,
        );

        return (
          <div key={environment.environmentId}>
            <p className="font-medium">
              {desktopHostLabel(environment.label, environment.environmentId)}
            </p>
            {!supported || candidates.length === 0 ? (
              <span className="text-muted-foreground">
                <T>No compatible project threads</T>
              </span>
            ) : (
              candidates.map((thread) => {
                const ref = scopeThreadRef(thread.environmentId, thread.id);

                const project = projects.find(
                  (p) => p.environmentId === thread.environmentId && p.id === thread.projectId,
                );

                return project ? (
                  <div key={thread.id}>
                    <Button size="compact" variant="ghost" onClick={() => choose(ref)}>
                      <span className="max-w-72 truncate">
                        {project.title} · {thread.title}
                      </span>
                    </Button>
                  </div>
                ) : null;
              })
            )}
          </div>
        );
      })}
    </div>
  );
}

function useDesktopCommand({ environmentId, threadId }: ScopedThreadRef) {
  const resolve = useMessages();
  const command = useAtomCommand(desktops.command, { reportFailure: false });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const run: Run = async (action) => {
    setPending(true);
    setError(null);
    const result = await command({ environmentId, input: { threadId, action } });
    setPending(false);

    if (Predicate.isTagged(result, "Failure")) {
      setError(formatEnvironmentQueryError(result.cause, resolve));

      return null;
    }

    return result.value;
  };

  return { error, setError, pending, run };
}

function DeviceWorkspace({ threadRef, host }: { threadRef: ScopedThreadRef; host: string }) {
  const { error, pending, run } = useDesktopCommand(threadRef);

  return (
    <DeviceDesktop
      host={host}
      environmentId={threadRef.environmentId}
      error={error}
      pending={pending}
      run={run}
    />
  );
}

function Workspace({
  linux,
  threadRef,
  visible,
  onAttachFile,
  scripts,
  reviewing,
  onCapture,
}: Props & {
  linux: boolean;
  scripts: readonly ProjectScript[];
  reviewing: boolean;
  onCapture: (id: string, active: boolean) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { environmentId, threadId } = threadRef;

  const query = useEnvironmentQuery(
    desktops.state({ environmentId, input: { threadId } }),
    resolve,
  );

  const { error, setError, pending, run } = useDesktopCommand(threadRef);
  const [ids, setIds] = useState<readonly string[]>([]);
  const [menu, setMenu] = useState(true);

  const show = useStableCallback((id: string, alongside = false) => {
    if (reviewing) return;
    setIds((current) => (alongside && current[0] && current[0] !== id ? [current[0], id] : [id]));
    setMenu(false);
  });

  const state = query.data;

  if (!state || query.error)
    return (
      <div className="space-y-2 p-3 text-muted-foreground">
        <p>{query.error ?? gt`Checking host…`}</p>
        {query.error ? (
          <Button size="compact" onClick={query.refresh}>
            <T>Retry</T>
          </Button>
        ) : null}
      </div>
    );
  const { host, sessions } = state;
  const open = ids.flatMap((id) => sessions.filter((s) => s.id === id));

  const browsing = menu || open.length === 0;

  return (
    <>
      {error ? (
        <div role="alert" className="flex items-center justify-between gap-2 px-3 text-destructive">
          {error}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Dismiss`}
            onClick={() => setError(null)}
          >
            <X />
          </Button>
        </div>
      ) : null}
      {open.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1 px-2">
          <Button
            size="compact"
            variant="ghost"
            disabled={reviewing}
            onClick={() => setMenu(!menu)}
          >
            <ChevronLeft />
            {menu ? gt`Back to desktop` : gt`Manage desktops`}
          </Button>
          {sessions
            .filter((s) => s.status === "running")
            .map((s) => (
              <Button
                key={s.id}
                size="compact"
                variant={ids.includes(s.id) ? "secondary" : "ghost-muted"}
                disabled={reviewing}
                onClick={() => show(s.id)}
              >
                <span className="max-w-36 truncate">{s.name}</span>
              </Button>
            ))}
        </div>
      ) : null}
      <div
        hidden={!browsing}
        className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-3 pb-4"
      >
        <div className="mx-auto flex max-w-lg flex-col gap-3">
          {host.status !== "ready" ? (
            <div className="space-y-3 rounded-xl border p-4">
              <h2 className="text-sm font-medium">
                <T>Set up Linux desktops</T>
              </h2>
              {linux ? (
                <p className="text-muted-foreground">
                  <T>Requires Linux, KVM and rootless Podman. Downloads stay on this host.</T>
                </p>
              ) : null}
              <div className="space-y-1 break-all font-mono text-muted-foreground">
                <p>{host.source}</p>
                <p>{host.download}</p>
                <p>{host.location}</p>
              </div>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap">{host.log}</pre>
              {host.status === "installing" ? (
                <Button disabled={pending} onClick={() => void run({ kind: "cancelSetup" })}>
                  <T>Cancel</T>
                </Button>
              ) : (
                <Button
                  disabled={pending || host.status === "unavailable"}
                  onClick={() => void run({ kind: "setup" })}
                >
                  {host.status === "failed" ? gt`Retry` : gt`Set up`}
                </Button>
              )}
            </div>
          ) : (
            <Launcher
              state={state}
              run={run}
              show={show}
              selection={open[0]}
              pending={pending}
              scripts={scripts}
              threadRef={threadRef}
            />
          )}
          {sessions.map((session) => (
            <SessionCard
              key={session.id}
              session={session}
              state={state}
              selected={ids[0]}
              show={show}
              run={run}
              pending={pending}
            />
          ))}
          {host.status === "ready" && sessions.length === 0 ? (
            <Button
              variant="ghost-muted"
              size="compact"
              disabled={pending}
              onClick={async () => {
                if (
                  await requestConfirmDialog(
                    gt`Remove desktop tools from this host? Saved disks and snapshots will stay.`,
                  )
                )
                  await run({ kind: "removeSetup" });
              }}
            >
              <T>Remove desktop tools</T>
            </Button>
          ) : null}
        </div>
      </div>
      <div hidden={browsing} className="@container min-h-0 flex-1">
        <div className="flex size-full min-h-0 flex-col gap-1 @min-[720px]:flex-row">
          {open.map((session) =>
            session.status === "running" ? (
              <DesktopScreen
                key={session.id}
                session={session}
                environmentId={environmentId}
                visible={visible && !browsing}
                onCapture={onCapture}
                onAttachFile={onAttachFile}
              />
            ) : (
              <div key={session.id} className="min-h-0 flex-1 space-y-2 overflow-auto px-3">
                <SessionCard
                  session={session}
                  state={state}
                  selected={ids[0]}
                  show={show}
                  run={run}
                  pending={pending}
                />
              </div>
            ),
          )}
        </div>
      </div>
    </>
  );
}

function SessionCard({
  session,
  state,
  selected,
  run,
  show,
  pending,
}: {
  session: DesktopSession;
  state: DesktopState;
  selected: string | undefined;
  run: Run;
  show: (id: string, alongside?: boolean) => void;
  pending: boolean;
}) {
  const gt = useGT();
  const { id, name, status, expiresAt } = session;
  const [snapshot, setSnapshot] = useState("");

  const statuses = {
    running: gt`Running`,
    starting: gt`Starting…`,
    stopped: gt`Stopped`,
    failed: gt`Failed`,
  };

  return (
    <div className="space-y-2 rounded-xl border p-3">
      <div className="flex items-center gap-2">
        <strong className="min-w-0 flex-1 truncate">{name}</strong>
        <span className="text-muted-foreground">{statuses[status]}</span>
        {status === "running" ? (
          <Button size="compact" onClick={() => show(id)}>
            <T>Open</T>
          </Button>
        ) : null}
        {status === "starting" ? (
          <Button
            size="compact"
            disabled={pending}
            onClick={() => void run({ kind: "cancel", id })}
          >
            <T>Cancel</T>
          </Button>
        ) : null}
        {status === "stopped" || status === "failed" ? (
          <Button
            size="compact"
            disabled={pending || state.host.status !== "ready"}
            onClick={async () => {
              if (await run({ kind: "resume", id })) show(id);
            }}
          >
            {status === "failed" ? gt`Retry` : gt`Resume`}
          </Button>
        ) : null}
      </div>
      <p className="break-all text-muted-foreground">
        {session.build} · {session.width} × {session.height}
      </p>
      {session.kept ? (
        <p>
          <T>Kept</T>
        </p>
      ) : expiresAt ? (
        <p className="text-warning-foreground">
          <T>
            Expires <Var>{new Date(expiresAt).toLocaleString()}</Var>
          </T>
        </p>
      ) : (
        <p className="text-muted-foreground">
          <T>
            Expires after <Var>{session.idleHours}</Var> hours without viewers.
          </T>
        </p>
      )}
      {session.recording ? (
        <p className="text-destructive">
          <T>Recording</T>
        </p>
      ) : null}
      {session.log ? (
        <details
          open={
            status === "failed" || status === "starting" || session.log.includes("Launch failed.")
          }
        >
          <summary className="cursor-pointer">
            <T>Logs</T>
          </summary>
          <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-all text-muted-foreground">
            {session.log}
          </pre>
        </details>
      ) : null}
      <fieldset disabled={pending} className="flex flex-wrap gap-1">
        {status === "running" && selected && selected !== id ? (
          <Button size="compact" variant="outline" onClick={() => show(id, true)}>
            <Layers />
            <T>Compare</T>
          </Button>
        ) : null}
        {!session.kept ? (
          <Button size="compact" variant="outline" onClick={() => void run({ kind: "keep", id })}>
            <T>Keep desktop</T>
          </Button>
        ) : null}
        {expiresAt ? (
          <Button size="compact" variant="outline" onClick={() => void run({ kind: "extend", id })}>
            <T>Extend</T>
          </Button>
        ) : null}
        {status === "running" ? (
          <Button
            size="compact"
            variant="outline"
            onClick={async () => {
              if (
                await requestConfirmDialog(
                  gt`Stop ${{ name }}? Open applications and unsaved changes will be lost.`,
                )
              )
                await run({ kind: "stop", id });
            }}
          >
            <T>Stop</T>
          </Button>
        ) : null}
        {status !== "starting" ? (
          <Button
            size="compact"
            variant="ghost-destructive"
            onClick={async () => {
              if (
                await requestConfirmDialog(
                  gt`Delete ${{ name }}, including all its files and unsaved work? Saved snapshots will stay.`,
                  { variant: "destructive" },
                )
              )
                await run({ kind: "discard", id });
            }}
          >
            <T>Discard</T>
          </Button>
        ) : null}
      </fieldset>
      {status !== "starting" ? (
        <details>
          <summary className="cursor-pointer text-muted-foreground">
            <T>Disk snapshots</T>
          </summary>
          <p className="my-2">
            <T>
              Only saved files are included. Open applications and unsaved changes are excluded.
            </T>
          </p>
          <div className="flex items-center gap-1">
            <Input
              size="compact"
              value={snapshot}
              maxLength={128}
              onChange={(e) => setSnapshot(e.target.value)}
              placeholder={gt`Snapshot name`}
            />
            <Button
              size="compact"
              variant="outline"
              disabled={!snapshot.trim() || pending}
              onClick={async () => {
                if (await run({ kind: "snapshot", id, name: snapshot.trim() })) setSnapshot("");
              }}
            >
              <T>Save snapshot</T>
            </Button>
          </div>
          {status === "stopped" || status === "failed"
            ? state.snapshots.map((s) => (
                <Button
                  key={s.id}
                  variant="ghost-destructive"
                  size="compact"
                  disabled={pending}
                  onClick={async () => {
                    if (
                      await requestConfirmDialog(
                        gt`Replace all files in ${{ name }} with ${{ snapshot: s.name }}? This cannot be undone.`,
                        { variant: "destructive" },
                      )
                    )
                      await run({ kind: "restore", snapshotId: s.id, id });
                  }}
                >
                  <T>
                    Replace with <Var>{s.name}</Var>
                  </T>
                </Button>
              ))
            : null}
        </details>
      ) : null}
    </div>
  );
}

function Launcher({
  state,
  selection,
  run,
  show,
  pending,
  scripts,
  threadRef,
}: {
  state: DesktopState;
  selection: DesktopSession | undefined;
  run: Run;
  show: (id: string, alongside?: boolean) => void;
  pending: boolean;
  scripts: readonly ProjectScript[];
  threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const key = "desktop:idle:" + scopedThreadKey(threadRef);
  const [hours, setHours] = useState(() => localStorage.getItem(key) ?? "24");
  const pendingLaunch = useRef<{ key: string; id: string } | null>(null);
  const [name, setName] = useState("Linux");
  const [mode, setMode] = useState<DesktopLaunch["kind"]>("empty");
  const [command, setCommand] = useState("");
  const [build, setBuild] = useState("");
  const [files, setFiles] = useState("");
  const [snapshotId, setSnapshotId] = useState("");

  const [plan, setPlan] = useState<{
    key: string;
    files: readonly string[];
    manifest: string;
  } | null>(null);

  const paths = files
    .split("\n")
    .map((p) => p.trim().replaceAll("\\", "/"))
    .filter(Boolean);

  const launch = (
    {
      empty: { kind: "empty" },
      command: { kind: "command", command: command.trim(), paths },
      build: { kind: "build", path: build.trim().replaceAll("\\", "/"), paths },
    } as const
  )[mode];

  const planKey = JSON.stringify(launch);
  const ready = mode === "empty" || plan?.key === planKey;
  const idleHours = Number(hours);
  const valid = Number.isInteger(idleHours) && idleHours >= 1 && idleHours <= 8760 && !!name.trim();
  const snapshot = state.snapshots.find((s) => s.id === snapshotId);

  const options = [
    { value: "", label: gt`Clean desktop` },
    ...state.snapshots.map((s) => ({ value: s.id, label: s.name + " · " + s.build })),
  ];

  async function start(alongside: boolean) {
    const identity = JSON.stringify([planKey, name.trim(), idleHours, snapshot?.id]);

    if (pendingLaunch.current?.key !== identity)
      pendingLaunch.current = { key: identity, id: randomUUID() };

    const action = {
      kind: "launch",
      requestId: pendingLaunch.current.id,
      name: name.trim(),
      launch,
      idleHours,
    } as const;

    const reviewed = mode !== "empty" && plan ? { ...action, manifest: plan.manifest } : action;
    const result = await run(snapshot ? { ...reviewed, snapshotId: snapshot.id } : reviewed);

    if (result?.id) {
      pendingLaunch.current = null;
      show(result.id, alongside);
      localStorage.setItem(key, hours);
    }
  }

  return (
    <fieldset disabled={pending} className="space-y-3 rounded-xl border p-3">
      <div className="flex items-center gap-2">
        <Input
          size="compact"
          value={name}
          maxLength={128}
          onChange={(e) => setName(e.target.value)}
          aria-label={gt`Desktop name`}
        />
        <label className="flex shrink-0 items-center gap-2 text-muted-foreground">
          <T>Idle hours</T>
          <span className="w-16">
            <Input
              size="compact"
              type="number"
              min={1}
              max={8760}
              value={hours}
              onChange={(e) => setHours(e.target.value)}
            />
          </span>
        </label>
      </div>
      {state.snapshots.length > 0 ? (
        <div className="flex items-center gap-1">
          <Select
            items={options}
            value={snapshot?.id ?? ""}
            onValueChange={(v) => setSnapshotId(v ?? "")}
          >
            <SelectTrigger size="compact" aria-label={gt`Start from`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {options.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {snapshot ? (
            <Button
              size="icon-sm"
              variant="ghost-destructive"
              aria-label={gt`Delete snapshot`}
              onClick={async () => {
                if (
                  await requestConfirmDialog(
                    gt`Delete snapshot ${{ name: snapshot.name }}? This cannot be undone.`,
                    { variant: "destructive" },
                  )
                )
                  await run({ kind: "deleteSnapshot", snapshotId: snapshot.id });
              }}
            >
              <X />
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-1">
        {(["empty", "command", "build"] as const).map((kind) => (
          <Button
            key={kind}
            size="compact"
            variant={kind === mode ? "secondary" : "ghost-muted"}
            aria-pressed={kind === mode}
            onClick={() => setMode(kind)}
          >
            {{ empty: gt`Empty`, command: gt`Run command`, build: gt`Existing build` }[kind]}
          </Button>
        ))}
      </div>
      {mode === "command" ? (
        <>
          {scripts.length ? (
            <div className="flex flex-wrap gap-1">
              {scripts.map((script) => (
                <Button
                  key={script.id}
                  size="xs"
                  variant="outline"
                  onClick={() => setCommand(script.command)}
                >
                  {script.name}
                </Button>
              ))}
            </div>
          ) : null}
          <Input
            size="compact"
            font="mono"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder={gt`Command inside the desktop`}
          />
        </>
      ) : null}
      {mode === "build" ? (
        <Input
          size="compact"
          font="mono"
          value={build}
          onChange={(e) => setBuild(e.target.value)}
          placeholder={gt`Executable path in this project`}
        />
      ) : null}
      {mode !== "empty" ? (
        <>
          <Textarea
            size="sm"
            rows={2}
            value={files}
            onChange={(e) => setFiles(e.target.value)}
            placeholder={gt`Project paths to copy, one per line. Use . for the project.`}
          />
          {plan?.key === planKey ? (
            <details open>
              <summary className="cursor-pointer">
                <T>Files to copy</T>
              </summary>
              <pre className="max-h-32 overflow-auto text-muted-foreground">
                {plan.files.join("\n")}
              </pre>
            </details>
          ) : null}
        </>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {mode !== "empty" ? (
          <Button
            size="compact"
            disabled={mode === "build" ? !build.trim() : !command.trim()}
            onClick={async () => {
              const result = await run({ kind: "plan", launch });

              if (result?.files && result.manifest)
                setPlan({ key: planKey, files: result.files, manifest: result.manifest });
            }}
          >
            <T>Review files</T>
          </Button>
        ) : null}
        {ready ? (
          <>
            <Button size="compact" disabled={!valid} onClick={() => void start(false)}>
              <Plus />
              {snapshot ? gt`Open a copy` : gt`Run in new desktop`}
            </Button>
            {selection?.status === "running" ? (
              <>
                <Button
                  size="compact"
                  disabled={!valid}
                  variant="outline"
                  onClick={() => void start(true)}
                >
                  <Layers />
                  <T>Open alongside</T>
                </Button>
                {mode !== "empty" && !snapshot && plan ? (
                  <Button
                    size="compact"
                    variant="outline"
                    onClick={async () => {
                      if (
                        (await requestConfirmDialog(
                          gt`Restart the app in ${{ name: selection.name }}? Changes in the app may be lost.`,
                        )) &&
                        (await run({
                          kind: "restart",
                          id: selection.id,
                          launch,
                          manifest: plan.manifest,
                        }))
                      )
                        show(selection.id);
                    }}
                  >
                    <Play />
                    <T>Restart app</T>
                  </Button>
                ) : null}
              </>
            ) : null}
          </>
        ) : null}
      </div>
    </fieldset>
  );
}
