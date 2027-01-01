import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { desktopHostLabel, deviceDesktopLabels } from "@t3tools/client-runtime/test-desktop/mobile";
import { DesktopSetupButton } from "./DesktopSetupButton";
import { DeviceDesktop } from "./DeviceDesktop";
import { cn, randomUUID } from "~/lib/utils";
import { useAtomValue } from "@effect/atom-react";
import { createDesktopEnvironmentAtoms } from "@t3tools/client-runtime/state/desktop";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectScript } from "@t3tools/contracts/project";
import type {
  DesktopAction,
  DesktopCommandResult,
  DesktopLaunch,
  DesktopIso,
  DesktopMachine,
  DesktopInventory,
  DesktopSession,
  DesktopState,
} from "@t3tools/contracts/testDesktop";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Predicate from "effect/Predicate";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronLeft,
  ExternalLink,
  Layers,
  Maximize,
  Minimize,
  Monitor,
  Play,
  Plus,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { createContext, use, useEffect, useState, useRef } from "react";
import { createPortal } from "react-dom";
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
import { releaseConfirmDialogContainer, requestConfirmDialog } from "~/confirmDialog";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useProjects, useQuietThreadShell, useVisibleThreadShells } from "~/state/entities";
import {
  type EnvironmentPresentation,
  useEnvironment,
  useEnvironments,
} from "~/state/environments";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { uploadDesktopIso } from "~/state/testDesktop";
import { Switch } from "~/components/ui/switch";
import { DesktopScreen, toggleDocumentFullscreen, type AttachFile } from "./DesktopScreen";
import { DesktopChrome } from "./FullscreenBar";
import { useDesktopWindow } from "./useDesktopWindow";

const desktops = createDesktopEnvironmentAtoms(connectionAtomRuntime);

type Run = (action: DesktopAction) => Promise<DesktopCommandResult | null>;

type Props = { threadRef: ScopedThreadRef; visible: boolean; onAttachFile: AttachFile | undefined };

type PanelProps = Props & {
  slot: HTMLElement | null;
  onPoppedOut: (poppedOut: boolean) => void;
};

type Target = { ref: ScopedThreadRef; session?: DesktopInventory[number] };

const WindowBody = createContext<HTMLElement | undefined>(undefined);

function useConfirm() {
  const container = use(WindowBody);

  return (message: string, options?: { variant?: "destructive" }) =>
    requestConfirmDialog(message, { ...options, container });
}

function useDesktopPermission(environmentId: EnvironmentId) {
  const allowed = useAtomValue(desktops.command.permissionAtom(environmentId));
  const readFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const readThreads = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);

  return allowed && readFiles && readThreads;
}

export default function DesktopPanel(props: PanelProps) {
  const [target, setTarget] = useState<Target & { selection: number }>({
    ref: props.threadRef,
    selection: 0,
  });

  const [deviceId, setDeviceId] = useState(props.threadRef.environmentId);
  const [device, setDevice] = useState(false);
  const environmentId = device ? deviceId : target.ref.environmentId;
  const environment = useEnvironment(environmentId);
  const thread = useQuietThreadShell(target.ref);
  const projects = useProjects();
  const projectId = thread?.projectId ?? target.session?.projectId;

  const project = projects.find(
    (p) => p.environmentId === target.ref.environmentId && p.id === projectId,
  );

  const settings = useEnvironmentSettings(target.ref.environmentId);
  const permitted = useDesktopPermission(environmentId);
  const capabilities = environment?.serverConfig?.environment.capabilities;

  const compatible =
    environment?.connection.phase === "connected" &&
    (device ? capabilities?.deviceDesktop : capabilities?.testDesktop);

  const labels = deviceDesktopLabels(useMessages());
  const [picking, setPicking] = useState(false);
  const [captures, setCaptures] = useState<readonly string[]>([]);

  const onCapture = useStableCallback((id: string, active: boolean) => {
    setCaptures((current) => (active ? [...current, id] : current.filter((item) => item !== id)));
  });

  const reviewing = captures.length > 0;
  const gt = useGT();

  const hostLabel = device
    ? desktopHostLabel(environment?.label, environmentId)
    : (environment?.label ?? environmentId);

  const pickerLabel = device ? gt`Choose device` : gt`Choose desktop`;

  // Always portalled into one node that moves between the thread and the pop-out, so open
  // screens keep their canvases and streams. Chromium kills a canvas whose window has closed,
  // so the node is adopted back while the window is still closing.
  const [container] = useState(() =>
    Object.assign(document.createElement("div"), { className: "size-full min-h-0" }),
  );

  const { popup, open } = useDesktopWindow(() => {
    releaseConfirmDialogContainer(container.ownerDocument.body);
    document.adoptNode(container);
    props.onPoppedOut(false);
  });

  const root = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const shown = props.visible || !!popup;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow the browser's full-screen state in whichever window shows the panel.
  useEffect(() => {
    const doc = popup?.document ?? document;
    const sync = () => setFullscreen(!!root.current && doc.fullscreenElement === root.current);
    sync();
    doc.addEventListener("fullscreenchange", sync);

    return () => doc.removeEventListener("fullscreenchange", sync);
  }, [popup]);

  async function popOut() {
    if (popup) {
      popup.close();

      return;
    }

    const child = await open(gt`Desktops`);
    setBlocked(child === null);

    if (!child) return;
    child.document.body.append(container);
    props.onPoppedOut(true);
  }

  function toggleFullscreen() {
    if (root.current) toggleDocumentFullscreen(root.current);
  }

  const switcher = (
    <>
      <Button
        variant={device ? "ghost" : "secondary"}
        size="compact"
        aria-pressed={!device}
        onClick={() => setDevice(false)}
      >
        <Layers />
        {labels.virtual}
      </Button>
      <Button
        variant={device ? "secondary" : "ghost"}
        size="compact"
        aria-pressed={device}
        disabled={reviewing}
        onClick={() => setDevice(true)}
      >
        <Monitor />
        {labels.device}
      </Button>
    </>
  );

  const actions = (
    <>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={popup ? gt`Return to thread` : gt`Open in separate window`}
        onClick={() => void popOut()}
      >
        {popup ? <Undo2 /> : <ExternalLink />}
      </Button>
      {(popup?.document ?? document).fullscreenEnabled ? (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={fullscreen ? gt`Exit full screen` : gt`Full screen`}
          onClick={toggleFullscreen}
        >
          {fullscreen ? <Minimize /> : <Maximize />}
        </Button>
      ) : null}
    </>
  );

  const content = (
    <div
      ref={root}
      className="group/panel relative flex size-full min-h-0 flex-col gap-2 overflow-hidden bg-background text-xs text-foreground"
    >
      <div
        className={cn(
          "flex flex-wrap items-center gap-1 border-b px-3 py-2",
          fullscreen && "group-has-[[data-screen-bar]]/panel:hidden",
        )}
      >
        {switcher}
        <div className="ml-auto flex gap-1">{actions}</div>
      </div>
      {blocked ? (
        <div role="alert" className="flex items-center justify-between gap-2 px-3 text-destructive">
          {gt`Allow pop-ups to open the desktop in a separate window.`}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Dismiss`}
            onClick={() => setBlocked(false)}
          >
            <X />
          </Button>
        </div>
      ) : null}
      <div
        className={cn(
          "flex shrink-0 items-center gap-2 px-3",
          fullscreen && "group-has-[[data-screen-bar]]/panel:hidden",
        )}
      >
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">
            {picking ? (device ? gt`Connected devices` : gt`Virtual desktops`) : hostLabel}
          </p>
          {!picking && !device && project ? (
            <p className="truncate text-muted-foreground">
              {project.title}
              {thread ? " · " + (thread.worktreePath ?? project.workspaceRoot) : null}
            </p>
          ) : null}
        </div>
        <Button
          variant="outline"
          size="compact"
          disabled={reviewing}
          aria-expanded={picking}
          onClick={() => setPicking(!picking)}
        >
          {picking ? gt`Cancel` : pickerLabel}
        </Button>
      </div>
      {picking && !reviewing ? (
        <HostPicker
          device={device}
          selected={environmentId}
          current={props.threadRef}
          chooseDevice={(id) => {
            setDeviceId(id);
            setPicking(false);
          }}
          chooseDesktop={(next) => {
            setTarget((previous) => ({ ...next, selection: previous.selection + 1 }));
            setPicking(false);
          }}
        />
      ) : !compatible || (!device && (!project || (!thread && !target.session))) ? (
        <p className="px-3 text-muted-foreground">
          <T>Choose a connected host that supports desktops.</T>
        </p>
      ) : !permitted ? (
        <p className="px-3 text-muted-foreground">
          <T>This connection cannot manage desktops.</T>
        </p>
      ) : device ? (
        shown && (
          <DeviceWorkspace
            key={deviceId}
            environmentId={deviceId}
            legacy={!capabilities?.desktopInventory}
            current={props.threadRef}
            host={hostLabel}
          />
        )
      ) : null}
      {!device && compatible && permitted && project && (thread || target.session) ? (
        <div hidden={picking} className="flex min-h-0 flex-1 flex-col gap-2">
          <Workspace
            key={target.selection}
            initialId={target.session?.id}
            linux={environment.serverConfig?.environment.platform.os === "linux"}
            visible={shown && !picking}
            reviewing={reviewing}
            onCapture={onCapture}
            onAttachFile={
              scopedThreadKey(props.threadRef) === scopedThreadKey(target.ref)
                ? props.onAttachFile
                : undefined
            }
            threadRef={target.ref}
            scripts={resolveProjectScripts(settings, project)}
          />
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      {props.slot
        ? createPortal(
            popup ? (
              <div className="flex size-full flex-col items-center justify-center gap-1 p-4 text-center text-xs text-muted-foreground">
                <p className="font-medium text-foreground">
                  <T>Desktops are in a separate window</T>
                </p>
                <p>
                  <T>Streaming continues there.</T>
                </p>
                <Button
                  variant="outline"
                  size="compact"
                  className="mt-2"
                  onClick={() => popup.close()}
                >
                  <Undo2 />
                  <T>Return to thread</T>
                </Button>
              </div>
            ) : (
              <div
                ref={(host) => {
                  if (host && container.parentNode !== host) host.append(container);
                }}
                className="size-full min-h-0"
              />
            ),
            props.slot,
          )
        : null}
      {createPortal(
        <DesktopChrome
          value={{
            fullscreen,
            poppedOut: !!popup,
            switcher,
            actions,
            onPoppedOut: props.onPoppedOut,
          }}
        >
          <WindowBody value={popup?.document.body}>{content}</WindowBody>
        </DesktopChrome>,
        container,
      )}
    </>
  );
}

type PickerProps = {
  device: boolean;
  selected: EnvironmentId;
  current: ScopedThreadRef;
  chooseDevice: (id: EnvironmentId) => void;
  chooseDesktop: (target: Target) => void;
};

function HostPicker(props: PickerProps) {
  const { environments } = useEnvironments();

  const hosts = environments.filter(
    ({ connection, serverConfig }) =>
      connection.phase === "connected" &&
      (props.device
        ? serverConfig?.environment.capabilities.deviceDesktop
        : serverConfig?.environment.capabilities.testDesktop),
  );

  return (
    <div className="min-h-0 space-y-2 overflow-y-auto px-3 pb-3">
      {hosts.length === 0 ? (
        <p className="text-muted-foreground">
          <T>Choose a connected host that supports desktops.</T>
        </p>
      ) : null}
      {hosts.map((host) => (
        <PickerHost key={host.environmentId} {...props} host={host} />
      ))}
    </div>
  );
}

function PickerHost({
  host,
  device,
  selected,
  current,
  chooseDevice,
  chooseDesktop,
}: PickerProps & { host: EnvironmentPresentation }) {
  const gt = useGT();
  const { environmentId, serverConfig } = host;
  const permitted = useDesktopPermission(environmentId);
  const active = selected === environmentId;
  const os = serverConfig?.environment.platform.os;

  return (
    <section className="space-y-2 rounded-xl border p-3">
      <div className="flex items-center gap-2">
        <Monitor className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{host.label}</p>
          <p className="truncate text-muted-foreground">
            {os && { darwin: "macOS", linux: "Linux", windows: "Windows", unknown: "" }[os]} ·{" "}
            {environmentId.slice(-8)}
          </p>
        </div>
        {device && permitted ? (
          <Button
            variant={active ? "secondary" : "outline"}
            size="compact"
            aria-pressed={active}
            onClick={() => chooseDevice(environmentId)}
          >
            {active ? gt`Selected` : gt`Select`}
          </Button>
        ) : null}
      </div>
      {!permitted ? (
        <p className="text-muted-foreground">
          <T>This connection cannot manage desktops.</T>
        </p>
      ) : !device ? (
        <VirtualChoices
          environmentId={environmentId}
          supported={!!serverConfig?.environment.capabilities.desktopInventory}
          current={current}
          choose={chooseDesktop}
        />
      ) : null}
    </section>
  );
}

function useSessionStatuses() {
  const gt = useGT();

  return {
    running: gt`Running`,
    starting: gt`Starting…`,
    stopped: gt`Stopped`,
    failed: gt`Failed`,
  };
}

function VirtualChoices({
  environmentId,
  supported,
  current,
  choose,
}: {
  environmentId: EnvironmentId;
  supported: boolean;
  current: ScopedThreadRef;
  choose: PickerProps["chooseDesktop"];
}) {
  const gt = useGT();
  const statuses = useSessionStatuses();
  const projects = useProjects();

  const query = useEnvironmentQuery(
    supported ? desktops.inventory({ environmentId, input: {} }) : null,
    useMessages(),
  );

  const [creating, setCreating] = useState(false);

  return (
    <>
      {!supported ? (
        <p className="text-muted-foreground">
          <T>Update this host to list all desktops.</T>
        </p>
      ) : query.error ? (
        <p role="alert">
          {query.error}{" "}
          <Button size="compact" onClick={query.refresh}>
            <T>Retry</T>
          </Button>
        </p>
      ) : !query.data ? (
        <p>{gt`Checking host…`}</p>
      ) : !query.data.length ? (
        <p className="text-muted-foreground">
          <T>No virtual desktops yet.</T>
        </p>
      ) : (
        query.data.map((session) => {
          const project = projects.find(
            (p) => p.environmentId === environmentId && p.id === session.projectId,
          );

          return (
            <div key={session.id} className="flex items-center gap-2 border-t pt-2">
              <Layers className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{session.name}</p>
                <p className="truncate text-muted-foreground">
                  {statuses[session.status]}
                  {project ? " · " + project.title : null}
                </p>
              </div>
              <Button
                size="compact"
                variant="outline"
                onClick={() =>
                  choose({ ref: scopeThreadRef(environmentId, session.threadId), session })
                }
              >
                <T>Open</T>
              </Button>
            </div>
          );
        })
      )}
      <Button
        size="compact"
        variant="ghost"
        aria-expanded={creating}
        onClick={() => setCreating(!creating)}
      >
        <Plus />
        <T>Choose workspace</T>
      </Button>
      {creating ? (
        <WorkspaceChoices environmentId={environmentId} current={current} choose={choose} />
      ) : null}
    </>
  );
}

function WorkspaceChoices({
  environmentId,
  current,
  choose,
}: {
  environmentId: EnvironmentId;
  current: ScopedThreadRef;
  choose: PickerProps["chooseDesktop"];
}) {
  const projects = useProjects();

  const byId = new Map(
    projects.filter((p) => p.environmentId === environmentId).map((p) => [p.id, p]),
  );

  const threads = useVisibleThreadShells();
  const workspaces = new Map<string, { ref: ScopedThreadRef; title: string; path: string }>();

  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.archivedAt) continue;

    const project = byId.get(thread.projectId);

    if (!project) continue;
    const path = thread.worktreePath ?? project.workspaceRoot;
    const key = JSON.stringify([project.id, path]);

    if (!workspaces.has(key) || thread.id === current.threadId) {
      workspaces.set(key, {
        ref: scopeThreadRef(environmentId, thread.id),
        title: project.title,
        path,
      });
    }
  }

  return workspaces.size === 0 ? (
    <p className="text-muted-foreground">
      <T>No compatible project threads</T>
    </p>
  ) : (
    <div className="space-y-2">
      {Array.from(workspaces, ([key, { ref, title, path }]) => (
        <div key={key} className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate">{title}</p>
            <p className="break-all text-muted-foreground">{path}</p>
          </div>
          <Button size="compact" variant="outline" onClick={() => choose({ ref })}>
            <T>Select</T>
          </Button>
        </div>
      ))}
    </div>
  );
}

function useDesktopCommand(environmentId: EnvironmentId, threadId?: ThreadId) {
  const resolve = useMessages();
  const command = useAtomCommand(desktops.command, { reportFailure: false });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const run: Run = async (action) => {
    setPending(true);
    setError(null);

    const result = await command({
      environmentId,
      input: threadId ? { threadId, action } : { action },
    });

    setPending(false);

    if (Predicate.isTagged(result, "Failure")) {
      setError(formatEnvironmentQueryError(result.cause, resolve));

      return null;
    }

    return result.value;
  };

  return { error, setError, pending, run };
}

function DeviceWorkspace({
  environmentId,
  host,
  legacy,
  current,
}: {
  environmentId: EnvironmentId;
  host: string;
  legacy: boolean;
  current: ScopedThreadRef;
}) {
  const threads = useVisibleThreadShells(legacy && current.environmentId !== environmentId);

  const legacyThread =
    current.environmentId === environmentId
      ? current.threadId
      : threads.find((t) => t.environmentId === environmentId && !t.archivedAt)?.id;

  const { error, pending, run } = useDesktopCommand(
    environmentId,
    legacy ? legacyThread : undefined,
  );

  if (legacy && !legacyThread)
    return (
      <p className="px-3 text-muted-foreground">
        <T>Update this host to use Device Desktop without a thread.</T>
      </p>
    );

  return (
    <DeviceDesktop
      host={host}
      environmentId={environmentId}
      error={error}
      pending={pending}
      run={run}
    />
  );
}

function Workspace({
  initialId,
  linux,
  threadRef,
  visible,
  onAttachFile,
  scripts,
  reviewing,
  onCapture,
}: Props & {
  initialId: string | undefined;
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

  const { error, setError, pending, run } = useDesktopCommand(environmentId, threadId);
  const { fullscreen } = use(DesktopChrome);
  const requestConfirm = useConfirm();
  const [ids, setIds] = useState<readonly string[]>(initialId ? [initialId] : []);
  const [menu, setMenu] = useState(!initialId);

  const show = useStableCallback((id: string, alongside = false) => {
    if (reviewing) return;
    // Four desktops fit the panel's grid and the host's running limit.
    setIds((current) =>
      alongside ? [...current.filter((item) => item !== id), id].slice(-4) : [id],
    );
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
        <div
          hidden={fullscreen && !browsing}
          className="flex shrink-0 flex-wrap items-center gap-1 px-2"
        >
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
          {sessions.map((session) => (
            <SessionCard
              key={session.id}
              session={session}
              state={state}
              open={ids}
              show={show}
              run={run}
              pending={pending}
            />
          ))}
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
              <div className="flex flex-wrap items-center gap-2">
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
                {host.status !== "installing" ? (
                  <DesktopSetupButton environmentId={environmentId} device={false} />
                ) : null}
              </div>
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
          {host.status === "ready" && sessions.length === 0 ? (
            <Button
              variant="ghost-muted"
              size="compact"
              disabled={pending}
              onClick={async () => {
                if (
                  await requestConfirm(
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
        <div
          className={cn(
            "size-full min-h-0 gap-1",
            open.length > 2
              ? "grid auto-rows-fr @min-[720px]:grid-cols-2"
              : "flex flex-col @min-[720px]:flex-row",
          )}
        >
          {open.map((session) =>
            session.status === "running" ? (
              <DesktopScreen
                key={session.id}
                session={session}
                environmentId={environmentId}
                visible={visible && !browsing}
                onManage={() => setMenu(true)}
                onCapture={onCapture}
                onAttachFile={onAttachFile}
              />
            ) : (
              <div key={session.id} className="min-h-0 flex-1 space-y-2 overflow-auto px-3">
                <SessionCard
                  session={session}
                  state={state}
                  open={ids}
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
  open,
  run,
  show,
  pending,
}: {
  session: DesktopSession;
  state: DesktopState;
  open: readonly string[];
  run: Run;
  show: (id: string, alongside?: boolean) => void;
  pending: boolean;
}) {
  const gt = useGT();
  const { id, name, status, expiresAt } = session;
  const [snapshot, setSnapshot] = useState("");

  const statuses = useSessionStatuses();
  const requestConfirm = useConfirm();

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
        {status === "running" && open.length > 0 && !open.includes(id) ? (
          <Button size="compact" variant="outline" onClick={() => show(id, true)}>
            <Layers />
            <T>Open alongside</T>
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
                await requestConfirm(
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
                await requestConfirm(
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
                      await requestConfirm(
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
  const requestConfirm = useConfirm();
  const windowBody = use(WindowBody);
  const key = "desktop:idle:" + scopedThreadKey(threadRef);
  const [hours, setHours] = useState(() => localStorage.getItem(key) ?? "24");
  const pendingLaunch = useRef<{ key: string; id: string } | null>(null);
  const [name, setName] = useState("Linux");
  const [mode, setMode] = useState<DesktopLaunch["kind"] | "iso">("empty");

  const [machine, setMachine] = useState<DesktopMachine>({
    os: "windows",
    network: false,
    memoryMb: 4096,
    cpus: 2,
    diskGb: 64,
  });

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
      iso: { kind: "empty" },
      command: { kind: "command", command: command.trim(), paths },
      build: { kind: "build", path: build.trim().replaceAll("\\", "/"), paths },
    } as const
  )[mode];

  const planKey = JSON.stringify(launch);
  const iso = mode === "iso";

  const ready =
    mode === "empty" ||
    (iso && !!state.isos?.some((item) => item.id === machine.isoId)) ||
    plan?.key === planKey;

  const idleHours = Number(hours);
  const valid = Number.isInteger(idleHours) && idleHours >= 1 && idleHours <= 8760 && !!name.trim();
  const snapshot = iso ? undefined : state.snapshots.find((s) => s.id === snapshotId);

  const options = [
    { value: "", label: gt`Clean desktop` },
    ...state.snapshots.map((s) => ({ value: s.id, label: s.name + " · " + s.build })),
  ];

  async function start(alongside: boolean) {
    const identity = JSON.stringify([
      planKey,
      name.trim(),
      idleHours,
      snapshot?.id,
      iso ? machine : null,
    ]);

    if (pendingLaunch.current?.key !== identity)
      pendingLaunch.current = { key: identity, id: randomUUID() };

    const action = {
      kind: "launch",
      requestId: pendingLaunch.current.id,
      name: name.trim(),
      launch,
      idleHours,
    } as const;

    const reviewed = iso
      ? { ...action, machine }
      : mode !== "empty" && plan
        ? { ...action, manifest: plan.manifest }
        : action;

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
      {state.snapshots.length > 0 && !iso ? (
        <div className="flex items-center gap-1">
          <Select
            items={options}
            value={snapshot?.id ?? ""}
            onValueChange={(v) => setSnapshotId(v ?? "")}
          >
            <SelectTrigger size="compact" aria-label={gt`Start from`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup portalContainer={windowBody}>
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
                  await requestConfirm(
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
        {(["empty", "command", "build", ...(state.isos ? (["iso"] as const) : [])] as const).map(
          (kind) => (
            <Button
              key={kind}
              size="compact"
              variant={kind === mode ? "secondary" : "ghost-muted"}
              aria-pressed={kind === mode}
              onClick={() => {
                setMode(kind);

                if (name === "Linux" && kind === "iso") setName(osNames[machine.os]);
                else if (mode === "iso" && name === osNames[machine.os]) setName("Linux");
              }}
            >
              {
                {
                  empty: gt`Empty`,
                  command: gt`Run command`,
                  build: gt`Existing build`,
                  iso: gt`Install from ISO`,
                }[kind]
              }
            </Button>
          ),
        )}
      </div>
      {iso && state.isos ? (
        <MachineFields
          isos={state.isos}
          machine={machine}
          threadRef={threadRef}
          run={run}
          onIso={(isoId) => setMachine((current) => ({ ...current, isoId }))}
          onChange={(next) => {
            if (name === osNames[machine.os]) setName(osNames[next.os]);
            setMachine(next);
          }}
        />
      ) : null}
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
      {mode === "command" || mode === "build" ? (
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
        {mode === "command" || mode === "build" ? (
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
                {(mode === "command" || mode === "build") &&
                !snapshot &&
                plan &&
                !selection.machine ? (
                  <Button
                    size="compact"
                    variant="outline"
                    onClick={async () => {
                      if (
                        (await requestConfirm(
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

const osNames = { windows: "Windows", linux: "Linux", other: "ISO" } as const;

const sizes = {
  memoryMb: [2048, 4096, 8192, 16384],
  cpus: [1, 2, 4, 8],
  diskGb: [32, 64, 128, 256],
} as const;

function MachineFields({
  isos,
  machine,
  threadRef,
  run,
  onChange,
  onIso,
}: {
  isos: readonly DesktopIso[];
  machine: DesktopMachine;
  threadRef: ScopedThreadRef;
  run: Run;
  onChange: (machine: DesktopMachine) => void;
  // Uploads finish later, so they set only the image and keep settings changed meanwhile.
  onIso: (isoId: string) => void;
}) {
  const gt = useGT();
  const requestConfirm = useConfirm();
  const windowBody = use(WindowBody);
  const [hostPath, setHostPath] = useState("");
  const [upload, setUpload] = useState<{ name: string; progress: number } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const cancel = useRef<AbortController | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const selected = isos.find((iso) => iso.id === machine.isoId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an upload left running after unmount has no progress or Cancel to show.
  useEffect(() => () => cancel.current?.abort(), []);

  function send(file: File) {
    const abort = new AbortController();
    cancel.current = abort;
    setUploadError(null);
    setUpload({ name: file.name, progress: 0 });

    void uploadDesktopIso(
      threadRef.environmentId,
      file,
      (progress) => setUpload({ name: file.name, progress }),
      abort.signal,
    )
      .then(onIso, () => {
        if (!abort.signal.aborted)
          setUploadError(gt`Upload failed. Check the connection and the host disk.`);
      })
      .finally(() => setUpload(null));
  }

  const choice = <K extends keyof typeof sizes>(
    key: K,
    label: string,
    format: (value: number) => string,
  ) => (
    <label className="flex min-w-0 flex-col gap-1 text-muted-foreground">
      {label}
      <Select
        items={sizes[key].map((value) => ({ value: String(value), label: format(value) }))}
        value={String(machine[key])}
        onValueChange={(value) => onChange({ ...machine, [key]: Number(value) })}
      >
        <SelectTrigger size="compact">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup portalContainer={windowBody}>
          {sizes[key].map((value) => (
            <SelectItem key={value} value={String(value)}>
              {format(value)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </label>
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1">
        {(["windows", "linux", "other"] as const).map((os) => (
          <Button
            key={os}
            size="compact"
            variant={os === machine.os ? "secondary" : "ghost-muted"}
            aria-pressed={os === machine.os}
            onClick={() =>
              onChange({
                ...machine,
                os,
                memoryMb: os === "windows" ? 4096 : 2048,
                diskGb: os === "windows" ? 64 : 32,
              })
            }
          >
            {{ windows: "Windows", linux: "Linux", other: gt`Other` }[os]}
          </Button>
        ))}
      </div>
      <div className="flex items-center gap-1">
        <Select
          items={isos.map((iso) => ({ value: iso.id, label: iso.name }))}
          value={selected?.id ?? null}
          onValueChange={(value) => {
            if (value) onIso(value);
          }}
        >
          <SelectTrigger size="compact" aria-label={gt`Installer image`}>
            <SelectValue placeholder={isos.length ? gt`Choose an ISO` : gt`Upload or add an ISO`} />
          </SelectTrigger>
          <SelectPopup portalContainer={windowBody}>
            {isos.map((iso) => (
              <SelectItem key={iso.id} value={iso.id}>
                {iso.name} · {(iso.size / 1024 ** 3).toFixed(1)} GB
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {selected ? (
          <Button
            size="icon-sm"
            variant="ghost-destructive"
            aria-label={gt`Delete ISO`}
            onClick={async () => {
              if (
                await requestConfirm(
                  gt`Delete ${{ name: selected.name }} from this host? Desktops installed from it keep their disks.`,
                  { variant: "destructive" },
                )
              )
                await run({ kind: "deleteIso", isoId: selected.id });
            }}
          >
            <X />
          </Button>
        ) : null}
      </div>
      {upload ? (
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate" role="status">
            {gt`Uploading ${{ name: upload.name }} · ${{ percent: Math.floor(upload.progress * 100) }}%`}
          </span>
          <Button size="compact" variant="outline" onClick={() => cancel.current?.abort()}>
            <T>Cancel</T>
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1">
          <Button size="compact" variant="outline" onClick={() => picker.current?.click()}>
            <Upload />
            <T>Upload ISO</T>
          </Button>
          <input
            ref={picker}
            type="file"
            accept=".iso,.img"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];

              if (file) send(file);
              e.target.value = "";
            }}
          />
          <div className="min-w-40 flex-1">
            <Input
              size="compact"
              font="mono"
              value={hostPath}
              onChange={(e) => setHostPath(e.target.value)}
              placeholder={gt`Or a path on the host`}
            />
          </div>
          <Button
            size="compact"
            variant="outline"
            disabled={!hostPath.trim()}
            onClick={async () => {
              const result = await run({ kind: "addIso", path: hostPath.trim() });

              if (result?.id) {
                setHostPath("");
                onIso(result.id);
              }
            }}
          >
            <T>Add</T>
          </Button>
        </div>
      )}
      {uploadError ? (
        <p role="alert" className="text-destructive">
          {uploadError}
        </p>
      ) : null}
      <div className="grid grid-cols-3 gap-2">
        {choice("memoryMb", gt`Memory`, (value) => value / 1024 + " GB")}
        {choice("cpus", gt`Processors`, String)}
        {choice("diskGb", gt`Disk`, (value) => value + " GB")}
      </div>
      <label className="flex items-center gap-2">
        <Switch
          size="sm"
          checked={machine.network}
          onCheckedChange={(network) => onChange({ ...machine, network })}
        />
        <span>
          <T>Internet access</T>
        </span>
      </label>
      <p className="text-muted-foreground">
        {machine.os === "windows" ? (
          <T>
            Windows gets UEFI with Secure Boot and a TPM 2.0. Windows 11 Home and Pro setup usually
            needs internet access and a Microsoft account. Whether a local account is offered
            depends on the edition and build.
          </T>
        ) : (
          <T>The machine boots the ISO under UEFI. Disks grow as the guest writes.</T>
        )}
      </p>
    </div>
  );
}
