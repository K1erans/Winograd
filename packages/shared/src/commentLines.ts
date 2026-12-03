/**
 * Counts comment lines in a unified diff by each file's extension. A heuristic, not a parser: a
 * line is a comment when it starts with a line marker, sits inside a block comment the diff shows
 * opening, or continues a `/*` block with `*`. Strings are skipped only when looking for a block
 * opener after code, and each hunk starts outside any block.
 */
interface CommentSyntax {
  readonly line: ReadonlyArray<string>;
  readonly blocks: ReadonlyArray<readonly [start: string, end: string]>;
}

const C_BLOCK = ["/*", "*/"] as const;
const C_LIKE: CommentSyntax = { line: ["//"], blocks: [C_BLOCK] };
const HASH: CommentSyntax = { line: ["#"], blocks: [] };
const MARKUP: CommentSyntax = { line: [], blocks: [["<!--", "-->"]] };
const COMPONENT: CommentSyntax = { line: ["//"], blocks: [["<!--", "-->"], C_BLOCK] };

const withSyntax = (syntax: CommentSyntax, extensions: string) =>
  extensions.split(" ").map((extension) => [extension, syntax] as const);

// Maps, so a name like `constructor` finds nothing.
const SYNTAX_BY_EXTENSION = new Map<string, CommentSyntax>([
  ...withSyntax(
    C_LIKE,
    "ts tsx mts cts js jsx mjs cjs java kt kts scala groovy gradle c h cc cpp cxx hpp hh cs go rs swift m mm dart php proto scss less jsonc json5 zig sol v",
  ),
  ...withSyntax(
    HASH,
    "py pyi rb sh bash zsh fish pl pm r yaml yml toml conf cfg cmake ex exs jl graphql gql properties ps1 nim tcl coffee gitignore gitattributes dockerignore env editorconfig",
  ),
  ...withSyntax(MARKUP, "html htm xml svg xhtml"),
  ...withSyntax(COMPONENT, "vue svelte astro"),
  ["css", { line: [], blocks: [C_BLOCK] }],
  ["sql", { line: ["--"], blocks: [C_BLOCK] }],
  ["lua", { line: ["--"], blocks: [["--[[", "]]"]] }],
  ["hs", { line: ["--"], blocks: [["{-", "-}"]] }],
  ["elm", { line: ["--"], blocks: [["{-", "-}"]] }],
  ["nix", { line: ["#"], blocks: [C_BLOCK] }],
  ["tf", { line: ["#", "//"], blocks: [C_BLOCK] }],
  ["ini", { line: [";", "#"], blocks: [] }],
  ["clj", { line: [";"], blocks: [] }],
  ["el", { line: [";"], blocks: [] }],
  ["lisp", { line: [";"], blocks: [] }],
  ["erl", { line: ["%"], blocks: [] }],
  ["tex", { line: ["%"], blocks: [] }],
]);

const SYNTAX_BY_NAME = new Map<string, CommentSyntax>([
  ["makefile", HASH],
  ["dockerfile", HASH],
  ["gemfile", HASH],
  ["rakefile", HASH],
  ["podfile", HASH],
  ["cmakelists.txt", HASH],
]);

function commentSyntaxFor(path: string): CommentSyntax | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");

  return (
    SYNTAX_BY_NAME.get(name) ??
    (dot === -1 ? undefined : SYNTAX_BY_EXTENSION.get(name.slice(dot + 1)))
  );
}

/** Index of `token` in `text` at or after `from`, outside '…', "…" and `…` strings. */
function indexOutsideStrings(text: string, token: string, from: number): number {
  let quote: string | null = null;

  for (let index = from; index < text.length; index++) {
    const char = text[index]!;

    if (quote !== null) {
      if (char === "\\") index++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (text.startsWith(token, index)) return index;
  }

  return -1;
}

interface LineClassification {
  readonly comment: boolean;
  readonly openBlockEnd: string | null;
}

/**
 * Whether `text` is a comment line, and the block end still open after it (`null` outside a
 * block). Text after a block closes on the same line makes the line code.
 */
function classifyLine(
  syntax: CommentSyntax,
  text: string,
  openBlockEnd: string | null,
): LineClassification {
  const trimmed = text.trim();

  if (openBlockEnd !== null) {
    const end = text.indexOf(openBlockEnd);

    if (end === -1) return { comment: true, openBlockEnd };
    const rest = text.slice(end + openBlockEnd.length).trim();

    return rest === "" ? { comment: true, openBlockEnd: null } : classifyLine(syntax, rest, null);
  }

  if (trimmed === "") return { comment: false, openBlockEnd: null };
  const block = syntax.blocks.find(([start]) => trimmed.startsWith(start));

  if (block) {
    const [start, end] = block;
    const close = trimmed.indexOf(end, start.length);

    if (close === -1) return { comment: true, openBlockEnd: end };
    const rest = trimmed.slice(close + end.length).trim();

    return rest === "" ? { comment: true, openBlockEnd: null } : classifyLine(syntax, rest, null);
  }

  if (syntax.line.some((marker) => trimmed.startsWith(marker))) {
    return { comment: true, openBlockEnd: null };
  }

  // A JSDoc-style continuation, also seen when a hunk starts inside a block the diff does not show.
  if (trimmed.startsWith("*") && syntax.blocks.includes(C_BLOCK)) {
    return { comment: true, openBlockEnd: null };
  }

  return { comment: false, openBlockEnd: blockLeftOpen(syntax, text) };
}

/** The end marker of a block comment that opens after code on this line and stays open. */
function blockLeftOpen(syntax: CommentSyntax, text: string): string | null {
  let from = 0;

  for (;;) {
    let next: { index: number; start: string; end: string } | null = null;

    for (const [start, end] of syntax.blocks) {
      const index = indexOutsideStrings(text, start, from);

      if (index !== -1 && (next === null || index < next.index)) next = { index, start, end };
    }

    if (next === null) return null;
    const close = text.indexOf(next.end, next.index + next.start.length);

    if (close === -1) return next.end;
    from = close + next.end.length;
  }
}

function diffHeaderPath(line: string): string {
  let path = line.slice(4).replace(/\t$/, "");

  if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);

  return path.replace(/^[ab]\//, "");
}

export interface CommentLineCounts {
  additions: number;
  deletions: number;
}

/**
 * Counts added and removed comment lines in a `git diff` patch, keeping one block state for the
 * old side (removed and context lines) and one for the new side (added and context lines).
 */
export function countPatchCommentLines(patch: string): CommentLineCounts {
  const counts = { additions: 0, deletions: 0 };
  let syntax: CommentSyntax | undefined;
  let inHeader = false;
  let oldPath: string | null = null;
  let oldBlock: string | null = null;
  let newBlock: string | null = null;

  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      syntax = undefined;
      oldPath = null;
      continue;
    }

    if (inHeader) {
      if (line.startsWith("--- ")) oldPath = diffHeaderPath(line);
      else if (line.startsWith("+++ ")) {
        const newPath = diffHeaderPath(line);
        const path = newPath === "/dev/null" ? oldPath : newPath;
        syntax = path === null ? undefined : commentSyntaxFor(path);
      } else if (line.startsWith("@@")) inHeader = false;

      if (inHeader) continue;
    }

    if (line.startsWith("@@")) {
      oldBlock = null;
      newBlock = null;
      continue;
    }

    if (syntax === undefined) continue;
    const marker = line[0];
    const text = line.slice(1);

    if (marker === "+") {
      const result = classifyLine(syntax, text, newBlock);
      newBlock = result.openBlockEnd;

      if (result.comment) counts.additions++;
    } else if (marker === "-") {
      const result = classifyLine(syntax, text, oldBlock);
      oldBlock = result.openBlockEnd;

      if (result.comment) counts.deletions++;
    } else if (marker === " ") {
      oldBlock = classifyLine(syntax, text, oldBlock).openBlockEnd;
      newBlock = classifyLine(syntax, text, newBlock).openBlockEnd;
    }
  }

  return counts;
}
