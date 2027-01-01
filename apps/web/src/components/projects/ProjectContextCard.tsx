import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  PROJECT_CONTEXT_MAX_UPLOADS,
  type ProjectContextEntry,
} from "@t3tools/contracts/projectContext";
import * as Predicate from "effect/Predicate";
import { T, part, plural, useGT, useMessages } from "gt-react";
import {
  FileTextIcon,
  FolderIcon,
  FolderPlusIcon,
  GithubIcon,
  LayersIcon,
  Link2Icon,
  PaperclipIcon,
  TextCursorInputIcon,
  type LucideIcon,
  XIcon,
} from "lucide-react";
import { type ChangeEvent, type ReactNode, useId, useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { uploadFileToEnvironment } from "../../lib/attachmentUploadQueue";
import { useEnvironment } from "../../state/environments";
import { useFilesystemReadAccess } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { getEnvironmentBrowsePlatform } from "../CommandPalette.logic";
import { AddTrackedFolderDialog } from "../settings/ProjectRepositoriesSettings";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { githubCloneTarget, joinHostPath } from "./projectContext.logic";

const UPLOAD_CONCURRENCY = 3;

const CONTEXT_ENTRY_ICONS: Record<ProjectContextEntry["kind"], LucideIcon> = {
  file: FileTextIcon,
  folder: FolderIcon,
  link: Link2Icon,
};

type ContextDialog = "text" | "github" | "folder" | null;

/** Files, text, repositories and linked folders every thread in the project can read. */
export function ProjectContextCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  /** Outermost first; their context is listed read-only below this project's own. */
  readonly ancestors: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const environment = useEnvironment(props.environmentId);
  const access = useFilesystemReadAccess(props.environmentId);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [dialog, setDialog] = useState<ContextDialog>(null);
  const [uploading, setUploading] = useState(0);
  const [busy, setBusy] = useState(false);

  const list = useEnvironmentQuery(
    projectEnvironment.contextList({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );

  const addUploads = useAtomCommand(projectEnvironment.contextAddUploads, "project context upload");
  const addText = useAtomCommand(projectEnvironment.contextAddText, "project context text");
  const linkFolder = useAtomCommand(projectEnvironment.contextLinkFolder, "project context link");
  const remove = useAtomCommand(projectEnvironment.contextRemove, "project context remove");

  const cloneRepository = useAtomCommand(
    projectEnvironment.contextCloneRepository,
    "project context clone",
  );

  const reportError = (title: string, description: string) =>
    toastManager.add(stackedThreadToast({ type: "error", title, description }));

  const uploadFiles = async (files: ReadonlyArray<File>) => {
    const tooLarge = files.filter((file) => file.size > PROVIDER_SEND_TURN_MAX_FILE_BYTES);

    const accepted = files.filter(
      (file) => file.size > 0 && file.size <= PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    );

    if (tooLarge.length > 0) {
      reportError(
        gt`Some files were skipped`,
        gt`${plural(
          { count: tooLarge.length },
          {
            one: part`${{ count: tooLarge.length }} file is`,
            other: part`${{ count: tooLarge.length }} files are`,
          },
        )} over ${{ limit: formatAttachmentSize(PROVIDER_SEND_TURN_MAX_FILE_BYTES, messages, locale) }}.`,
      );
    }

    if (accepted.length === 0) return;

    setUploading(accepted.length);

    const uploaded: Array<{ attachmentId: string; relativePath: string }> = [];
    const failed: Array<string> = [];
    const pending = [...accepted];

    // A few at a time, like composer attachments, so a large folder doesn't flood the connection.
    const worker = async () => {
      for (let file = pending.shift(); file !== undefined; file = pending.shift()) {
        try {
          const attachmentId = await uploadFileToEnvironment({
            environmentId: props.environmentId,
            file,
          });

          uploaded.push({ attachmentId, relativePath: file.webkitRelativePath || file.name });
        } catch {
          failed.push(file.name);
        }

        setUploading((count) => Math.max(0, count - 1));
      }
    };

    await Promise.all(Array.from({ length: UPLOAD_CONCURRENCY }, worker));
    setUploading(0);

    for (let start = 0; start < uploaded.length; start += PROJECT_CONTEXT_MAX_UPLOADS) {
      await addUploads({
        environmentId: props.environmentId,
        input: {
          projectId: props.projectId,
          files: uploaded.slice(start, start + PROJECT_CONTEXT_MAX_UPLOADS),
        },
      });
    }

    if (failed.length > 0) {
      reportError(
        gt`Some files did not upload`,
        failed.slice(0, 5).join(", ") + (failed.length > 5 ? "…" : ""),
      );
    }
  };

  const onPicked = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // Clearing lets the same file be picked again after removing it.
    event.target.value = "";
    void uploadFiles(files);
  };

  const removeEntry = async (entry: ProjectContextEntry) => {
    const confirmed =
      (await requestConfirmDialog(
        entry.kind === "link"
          ? gt`Unlink ${{ name: entry.name }}? The folder itself stays where it is.`
          : gt`Remove ${{ name: entry.name }} from this project's context?`,
        { variant: "destructive" },
      )) ?? true;

    if (!confirmed) return;

    await remove({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, name: entry.name },
    });
  };

  const entries = list.data?.entries ?? [];

  return (
    <section className="rounded-xl border bg-card" aria-labelledby="project-context-heading">
      <div className="flex items-center justify-between gap-2 px-4 py-3">
        <h2 id="project-context-heading" className="flex items-center gap-2 font-medium">
          <LayersIcon className="size-4 text-muted-foreground" />
          <T>Context</T>
        </h2>
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="outline"
                size="xs"
                data-testid="project-context-add"
                disabled={busy || uploading > 0}
              />
            }
          >
            <T>Add</T>
          </MenuTrigger>
          <MenuPopup align="end" className="min-w-56">
            <MenuSub>
              <MenuSubTrigger>
                <PaperclipIcon />
                <T>Upload from device</T>
              </MenuSubTrigger>
              <MenuSubPopup>
                <MenuItem onClick={() => filesInput.current?.click()}>
                  <T>Files</T>
                </MenuItem>
                <MenuItem onClick={() => folderInput.current?.click()}>
                  <T>Folder</T>
                </MenuItem>
              </MenuSubPopup>
            </MenuSub>
            <MenuItem onClick={() => setDialog("text")}>
              <TextCursorInputIcon />
              <T>Add text content</T>
            </MenuItem>
            <MenuSeparator />
            <MenuItem onClick={() => setDialog("github")}>
              <GithubIcon />
              <T>GitHub</T>
            </MenuItem>
            <MenuSeparator />
            <MenuItem onClick={() => setDialog("folder")}>
              <FolderPlusIcon />
              <T>Link local folder</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
        <input ref={filesInput} type="file" multiple hidden onChange={onPicked} />
        <input
          ref={folderInput}
          type="file"
          multiple
          hidden
          onChange={onPicked}
          {...{ webkitdirectory: "" }}
        />
      </div>

      <div className="border-t px-2 py-2">
        {uploading > 0 ? (
          <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">
            {gt`Uploading ${plural(
              { count: uploading },
              {
                one: part`${{ count: uploading }} file`,
                other: part`${{ count: uploading }} files`,
              },
            )}…`}
          </p>
        ) : null}
        {list.error ? (
          <p role="alert" className="px-2 py-1.5 text-sm text-destructive">
            {list.error}
          </p>
        ) : entries.length === 0 ? (
          list.isPending ? null : (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">
              <T>
                Add files, text, repositories or folders. Every thread in this project can read
                them.
              </T>
            </p>
          )
        ) : (
          <ul className="flex flex-col">
            {entries.map((entry) => (
              <ContextEntryRow key={entry.name} entry={entry}>
                <span className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt`Remove ${{ name: entry.name }}`}
                    onClick={() => void removeEntry(entry)}
                  >
                    <XIcon />
                  </Button>
                </span>
              </ContextEntryRow>
            ))}
          </ul>
        )}
      </div>
      {props.ancestors.map((ancestor) => (
        <InheritedContext
          key={ancestor.id}
          environmentId={props.environmentId}
          projectId={ancestor.id}
          title={ancestor.title}
        />
      ))}
      <p className="border-t px-4 py-2 text-xs text-muted-foreground">
        {gt`Stored on ${{ machine: environment?.label ?? gt`this project's machine` }}`}
      </p>

      {dialog === "text" ? (
        <AddTextContentDialog
          onClose={() => setDialog(null)}
          onSave={async (title, contents) => {
            setBusy(true);

            const result = await addText({
              environmentId: props.environmentId,
              input: { projectId: props.projectId, title, contents },
            });

            setBusy(false);

            return !Predicate.isTagged(result, "Failure");
          }}
        />
      ) : null}
      {dialog === "github" ? (
        <AddGitHubDialog
          onClose={() => setDialog(null)}
          onAdd={async (repository) => {
            const target = githubCloneTarget(repository);
            const directory = list.data?.directory;

            if (target === null || directory === undefined) return false;
            setBusy(true);

            const taken = new Set(entries.map((entry) => entry.name));
            let name = target.name;

            for (let suffix = 2; taken.has(name); suffix += 1) name = `${target.name}-${suffix}`;

            const result = await cloneRepository({
              environmentId: props.environmentId,
              input: {
                remoteUrl: target.remoteUrl,
                destinationPath: joinHostPath(directory, name),
              },
            });

            setBusy(false);
            list.refresh();

            return !Predicate.isTagged(result, "Failure");
          }}
        />
      ) : null}
      {dialog === "folder" ? (
        <AddTrackedFolderDialog
          environmentId={props.environmentId}
          workspaceRoot={props.workspaceRoot}
          platform={getEnvironmentBrowsePlatform(
            environment?.serverConfig?.environment.platform.os,
          )}
          canBrowse={access.canReadFiles}
          busy={busy}
          copy={{
            title: <T>Link local folder</T>,
            description: (
              <T>
                Link a folder on this project's machine. Threads read it where it is, so changes to
                it show up without adding it again.
              </T>
            ),
            submit: <T>Link folder</T>,
          }}
          onClose={() => setDialog(null)}
          onAdd={(folder) => {
            setBusy(true);
            void linkFolder({
              environmentId: props.environmentId,
              input: { projectId: props.projectId, path: folder.path },
            }).then((result) => {
              setBusy(false);

              if (!Predicate.isTagged(result, "Failure")) setDialog(null);
            });
          }}
        />
      ) : null}
    </section>
  );
}

function AddTextContentDialog(props: {
  readonly onClose: () => void;
  readonly onSave: (title: string, contents: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const titleId = useId();
  const contentsId = useId();
  const [title, setTitle] = useState("");
  const [contents, setContents] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!title.trim() || !contents.trim() || saving) return;
    setSaving(true);
    const saved = await props.onSave(title.trim(), contents);
    setSaving(false);

    if (saved) props.onClose();
  };

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Add text content</T>
          </DialogTitle>
          <DialogDescription>
            <T>Saved as a file in the project's context.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor={titleId}>
                <T>Title</T>
              </Label>
              <Input
                id={titleId}
                autoFocus
                placeholder={gt`Name your content`}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor={contentsId}>
                <T>Content</T>
              </Label>
              <Textarea
                id={contentsId}
                className="min-h-64"
                placeholder={gt`Type or paste in content…`}
                value={contents}
                onChange={(event) => setContents(event.target.value)}
              />
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={saving} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            size="sm"
            disabled={saving || !title.trim() || !contents.trim()}
            onClick={() => void save()}
          >
            <T>Add content</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function AddGitHubDialog(props: {
  readonly onClose: () => void;
  readonly onAdd: (repository: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const inputId = useId();
  const [repository, setRepository] = useState("");
  const [saving, setSaving] = useState(false);
  const valid = githubCloneTarget(repository) !== null;

  const add = async () => {
    if (!valid || saving) return;
    setSaving(true);
    const added = await props.onAdd(repository);
    setSaving(false);

    if (added) props.onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Add from GitHub</T>
            </DialogTitle>
            <DialogDescription>
              <T>Clones the repository into the project's context on its machine.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <Label htmlFor={inputId}>
                <T>Repository</T>
              </Label>
              <Input
                id={inputId}
                autoFocus
                font="mono"
                autoComplete="off"
                spellCheck={false}
                placeholder={gt`owner/repository or URL`}
                value={repository}
                onChange={(event) => setRepository(event.target.value)}
              />
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={props.onClose}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="sm" disabled={!valid || saving}>
              {saving ? <T>Cloning…</T> : <T>Add repository</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** One entry of a context list; `children` holds its actions. */
function ContextEntryRow(props: {
  readonly entry: ProjectContextEntry;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const { entry } = props;
  const Icon = CONTEXT_ENTRY_ICONS[entry.kind];

  return (
    <li className="group flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/50">
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{entry.name}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {entry.kind === "link"
            ? (entry.target ?? gt`Linked folder`)
            : entry.sizeBytes === undefined
              ? null
              : formatAttachmentSize(entry.sizeBytes, messages, locale)}
        </span>
      </span>
      {props.children}
    </li>
  );
}

/** An ancestor's context, read-only here: threads in this project can read it too. */
function InheritedContext(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
}) {
  const gt = useGT();

  const list = useEnvironmentQuery(
    projectEnvironment.contextList({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
  );

  const entries = list.data?.entries ?? [];

  if (list.error === null && entries.length === 0) return null;

  return (
    <div data-testid="project-inherited-context" className="border-t px-2 py-2">
      <p className="px-2 py-1 text-xs font-medium text-muted-foreground">
        {gt`Inherited from ${{ project: props.title }}`}
      </p>
      {list.error === null ? (
        <ul className="flex flex-col">
          {entries.map((entry) => (
            <ContextEntryRow key={entry.name} entry={entry} />
          ))}
        </ul>
      ) : (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">
          <T>Unavailable</T>
        </p>
      )}
    </div>
  );
}
