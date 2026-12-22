import type { AgentFeedbackMode } from "@t3tools/contracts";
import { PROJECT_PATH_SEPARATOR } from "@t3tools/shared/projectTree";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** Omit feedback instructions when the tool is disabled. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `wino` command fails or gives a wrong result, the user corrects how you use Winograd, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about Winograd, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, ci_logs and ci_rerun for PRs and checks, not forge CLIs, unless the user asks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/** Omit model and effort when the harness can change them without resending this text. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread and the project's instructions and context. */
  readonly runtimePolicy?:
    | Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace" | "project">
    | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");

  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && !isUnnamedSetting(model) ? `, as ${modelLabel}` : "";
  const effortInfo = effort && !isUnnamedSetting(effort) ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in Winograd through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in Winograd's files viewer.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";

  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);

  const project =
    runtime.runtimePolicy === undefined ? "" : buildProjectInstructions(runtime.runtimePolicy);

  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;

  return [linked + feedback, workspace, project].filter((part) => part !== "").join("\n\n");
}

const isUnnamedSetting = (value: string) => /^(auto|default)$/i.test(value);

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;

// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );

  if (label.length === 0) return "folder";

  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;

  if (workspace === undefined || workspace.folders.length === 0) return "";

  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];

  const tail = ["</workspace_folders>"];

  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );

  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];

  for (const entry of entries) {
    budget -= byteLength(entry) + 1;

    if (budget < 0) break;
    shown.push(entry);
  }

  const hidden = entries.length - shown.length;

  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}

const PROJECT_CONTEXT_LISTED_ENTRIES = 100;

const INHERITED_NOTE =
  "These come from this project and the projects it sits inside, outermost first. Later ones win when they conflict.";

type ProjectSource = Omit<NonNullable<ProviderAdapterRuntimePolicy["project"]>, "inherited"> & {
  readonly pathLabel: string;
};

type ProjectSourceWithContext = ProjectSource & { readonly contextDirectory: string };

const setsInstructions = (source: ProjectSource) => source.instructions.trim() !== "";

const setsContext = (source: ProjectSource): source is ProjectSourceWithContext =>
  source.contextDirectory !== null && source.contextEntries.length > 0;

function contextListing(source: ProjectSource): Array<string> {
  const shown = source.contextEntries.slice(0, PROJECT_CONTEXT_LISTED_ENTRIES);
  const hidden = source.contextEntries.length - shown.length;

  return [
    ...shown.map((entry) =>
      entry.kind === "file"
        ? `- ${folderPath(entry.name)}`
        : entry.kind === "link" && entry.target !== undefined
          ? `- ${folderPath(entry.name)}/ (linked folder: ${folderPath(entry.target)})`
          : `- ${folderPath(entry.name)}/`,
    ),
    ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []),
  ];
}

const PATH_LABEL_MAX_LENGTH = 160;
const ELIDED_PATH_START = `…${PROJECT_PATH_SEPARATOR}`;

/** A project path label cut to `limit` characters from the top level down, keeping its own title. */
export function clipPathLabel(label: string, limit = PATH_LABEL_MAX_LENGTH): string {
  if (label.length <= limit) return label;
  const kept: Array<string> = [];
  let length = ELIDED_PATH_START.length - PROJECT_PATH_SEPARATOR.length;

  for (const title of label.split(PROJECT_PATH_SEPARATOR).toReversed()) {
    length += PROJECT_PATH_SEPARATOR.length + title.length;

    if (length > limit) break;
    kept.unshift(title);
  }

  return kept.length === 0
    ? `…${label.slice(1 - limit)}`
    : `${ELIDED_PATH_START}${kept.join(PROJECT_PATH_SEPARATOR)}`;
}

function bySource<S extends ProjectSource>(
  sources: ReadonlyArray<S>,
  body: (source: S) => ReadonlyArray<string>,
): Array<string> {
  return sources.flatMap((source) => [
    "",
    `From ${folderPath(clipPathLabel(source.pathLabel))}:`,
    ...body(source),
  ]);
}

/**
 * The instructions and context the user set on the thread's project page and on the projects it
 * sits inside. Empty when none is set.
 */
export function buildProjectInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "project">,
): string {
  const project = runtimePolicy.project;

  if (project === undefined) return "";
  const inherited = project.inherited ?? [];
  const own = { ...project, pathLabel: project.pathLabel ?? "" };
  const sources = [...inherited, own];
  const parts: Array<string> = [];

  // A block names its sources only when a project this one sits inside adds to it.
  if (sources.some(setsInstructions)) {
    parts.push(
      [
        "<project_instructions>",
        "The user set these instructions for every thread in this project. Follow them alongside your other instructions:",
        ...(inherited.some(setsInstructions)
          ? [
              INHERITED_NOTE,
              ...bySource(sources.filter(setsInstructions), (source) => [
                source.instructions.trim(),
              ]),
            ]
          : [own.instructions.trim()]),
        "</project_instructions>",
      ].join("\n"),
    );
  }

  if (inherited.some(setsContext)) {
    parts.push(
      [
        "<project_context>",
        "The user added these files and folders as context for this project. Read the ones that bear on the task before answering; don't change them unless asked.",
        ...bySource(sources.filter(setsContext), (source) => [
          `They are in ${folderPath(source.contextDirectory)}.`,
          ...contextListing(source),
        ]),
        "</project_context>",
      ].join("\n"),
    );
  } else if (setsContext(own)) {
    parts.push(
      [
        "<project_context>",
        `The user added these files and folders as context for this project. They are in ${folderPath(own.contextDirectory)}. Read the ones that bear on the task before answering; don't change them unless asked.`,
        ...contextListing(own),
        "</project_context>",
      ].join("\n"),
    );
  }

  return parts.join("\n\n");
}
