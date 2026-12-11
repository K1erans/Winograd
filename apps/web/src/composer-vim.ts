export type VimMode = "insert" | "normal" | "visual" | "visual-line";

export interface VimRegister {
  /** Flat text (see VimTextView); linewise text has no trailing "\n". */
  readonly text: string;
  readonly linewise: boolean;
}

export interface VimState {
  readonly mode: VimMode;
  /** Keys of an incomplete command, e.g. "2d", "g", "r", "di"; "" when idle. */
  readonly pending: string;
  readonly register: VimRegister | null;
  /** Offset; non-null only in visual modes. */
  readonly visualAnchor: number | null;
  /** Column j/k try to keep; cleared by horizontal motions. */
  readonly goalColumn: number | null;
}

export const INITIAL_VIM_STATE: VimState = {
  mode: "insert",
  pending: "",
  register: null,
  visualAnchor: null,
  goalColumn: null,
};

/** Flat view of the document. Textblocks joined by "\n"; every inline non-text leaf (mention, skill, citation chip, image) is one "￼". */
export interface VimTextView {
  readonly text: string;
  readonly anchor: number;
  readonly head: number;
}

export interface VimKey {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}

export interface VimResult {
  readonly state: VimState;
  /** false: the key is not Vim's; the editor and app handle it as if Vim mode were off. */
  readonly handled: boolean;
  /** At most one text change, in offsets of the view passed in. */
  readonly edit: { readonly from: number; readonly to: number; readonly text: string } | null;
  /** Range of the view passed in that this key copied into the register (yank, delete, change), for the adapter to keep rich nodes. */
  readonly copied: { readonly from: number; readonly to: number } | null;
  /** New selection in offsets of the text AFTER `edit`. null: leave the editor's selection. Collapsed (anchor === head) except in visual modes, where it is the inclusive range the adapter shows. */
  readonly selection: { readonly anchor: number; readonly head: number } | null;
  /** Editor history step(s) to run, after nothing else. */
  readonly history: { readonly kind: "undo" | "redo"; readonly count: number } | null;
}

type Operator = "d" | "c" | "y";

interface Range {
  readonly from: number;
  readonly to: number;
}

interface OperatorRange extends Range {
  readonly linewise: boolean;
}

type Edit = NonNullable<VimResult["edit"]>;

type OperatorTarget =
  | { readonly kind: "line" }
  | { readonly kind: "object"; readonly around: boolean }
  | { readonly kind: "motion"; readonly key: MotionKey };

interface Counted {
  readonly count: number;
  readonly hasCount: boolean;
}

type Command =
  | { readonly kind: "partial" }
  | { readonly kind: "invalid" }
  | ({ readonly kind: "motion"; readonly key: MotionKey } & Counted)
  | ({ readonly kind: "object"; readonly around: boolean } & Counted)
  | ({
      readonly kind: "operator";
      readonly operator: Operator;
      readonly target: OperatorTarget;
    } & Counted)
  | ({ readonly kind: "replace"; readonly char: string } & Counted)
  | ({ readonly kind: "command"; readonly key: string } & Counted);

interface MotionInput {
  readonly text: string;
  readonly head: number;
  readonly count: number;
  readonly hasCount: boolean;
  readonly goalColumn: number | null;
}

interface MotionResult {
  readonly target: number;
  readonly linewise?: boolean;
  readonly inclusive?: boolean;
  readonly goalColumn?: number;
}

type Motion = (input: MotionInput) => MotionResult | null;

interface Context {
  readonly state: VimState;
  readonly text: string;
  readonly head: number;
}

const OBJECT_CHAR = "￼";
const MAX_COUNT = 10_000;

const MODIFIER_KEYS = new Set(
  "Alt AltGraph CapsLock Control Fn FnLock Hyper Meta NumLock OS ScrollLock Shift Super Symbol SymbolLock".split(
    " ",
  ),
);

const NORMAL_COMMANDS = new Set("xXDCYsSpPiaIAoOuvV");
const VISUAL_COMMANDS = new Set("dxcsypPovV");

// Text helpers. A line is [lineStart, lineEnd); lineEnd is its "\n" or the text length.

function lineStart(text: string, offset: number) {
  return offset <= 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

function lineEnd(text: string, offset: number) {
  const newline = text.indexOf("\n", offset);

  return newline === -1 ? text.length : newline;
}

function lineIndex(text: string, offset: number) {
  let index = 0;

  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) index++;

  return index;
}

function lineStartAt(text: string, index: number) {
  let offset = 0;

  for (let i = 0; i < index; i++) offset = text.indexOf("\n", offset) + 1;

  return offset;
}

function clampLine(text: string, index: number) {
  return Math.min(Math.max(index, 0), lineIndex(text, text.length));
}

// ProseMirror offsets are UTF-16. Vim motions and inclusive ranges count visible characters.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function graphemeStart(text: string, offset: number) {
  if (offset <= 0 || offset >= text.length || text.charCodeAt(offset) < 128) return offset;

  return graphemes.segment(text).containing(offset)?.index ?? offset;
}

export function graphemeEnd(text: string, offset: number) {
  if (offset >= text.length) return text.length;

  if (text.charCodeAt(offset) < 128 && text.charCodeAt(offset + 1) < 128) return offset + 1;
  const part = graphemes.segment(text).containing(offset);

  return part ? part.index + part.segment.length : text.length;
}

function moveCharacters(text: string, head: number, delta: number) {
  const limit = delta < 0 ? lineStart(text, head) : lineEnd(text, head);

  if (delta === 1) return head === limit ? null : graphemeEnd(text, head);

  if (delta === -1) return head === limit ? null : graphemeStart(text, head - 1);
  const segments = graphemes.segment(text);
  let target = head;

  for (let i = 0; i < Math.abs(delta); i++) {
    if (target === limit) return null;
    const part = segments.containing(delta < 0 ? target - 1 : target);

    if (!part) return null;
    target = delta < 0 ? part.index : part.index + part.segment.length;
  }

  return target;
}

/** Normal-mode caret: on a character, never on a line's "\n" unless the line is empty. */
function clampCaret(text: string, offset: number) {
  const start = lineStart(text, Math.min(Math.max(offset, 0), text.length));
  const end = lineEnd(text, start);

  return graphemeStart(text, Math.min(Math.max(offset, start), Math.max(start, end - 1)));
}

function firstNonBlank(text: string, start: number) {
  let offset = start;

  while (text[offset] === " " || text[offset] === "\t") offset++;

  return offset;
}

function isBlank(char: string | undefined) {
  return char !== undefined && /\s/.test(char);
}

function isEmptyLine(text: string, offset: number) {
  return (
    (offset === 0 || text[offset - 1] === "\n") && (offset === text.length || text[offset] === "\n")
  );
}

/** 0 blank, 1 punctuation (or any non-blank for WORDs), 2 word characters, 3 an inline node (always a word of its own). */
function wordClass(char: string, big: boolean) {
  if (isBlank(char)) return 0;

  if (big) return 1;

  if (char === OBJECT_CHAR) return 3;

  return /[\p{L}\p{N}_]/u.test(char) ? 2 : 1;
}

function sameWord(a: string | undefined, b: string | undefined, big: boolean) {
  if (a === undefined || b === undefined) return false;
  const kind = wordClass(a, big);

  return kind !== 0 && kind !== 3 && kind === wordClass(b, big);
}

function nextWordStart(text: string, offset: number, big: boolean) {
  let next = offset;

  if (next < text.length && !isBlank(text[next])) {
    next++;

    while (next < text.length && sameWord(text[next - 1], text[next], big)) next++;
  }

  while (next < text.length && isBlank(text[next])) {
    if (next > offset && isEmptyLine(text, next)) break;
    next++;
  }

  return next;
}

function previousWordStart(text: string, offset: number, big: boolean) {
  if (offset <= 0) return null;
  let previous = offset - 1;

  while (previous > 0 && isBlank(text[previous]) && !isEmptyLine(text, previous)) previous--;

  if (!isBlank(text[previous])) {
    while (previous > 0 && sameWord(text[previous - 1], text[previous], big)) previous--;
  }

  return previous;
}

function wordEnd(text: string, offset: number, big: boolean, stayOnEnd: boolean) {
  let end = stayOnEnd ? offset : offset + 1;

  while (end < text.length && isBlank(text[end])) end++;

  if (end >= text.length) return null;

  while (end + 1 < text.length && sameWord(text[end], text[end + 1], big)) end++;

  return end;
}

/** Applies a step `count` times, stopping when it fails or stalls; null when it never moved. */
function repeatStep(
  start: number,
  count: number,
  step: (offset: number, index: number) => number | null,
) {
  let offset = start;

  for (let i = 0; i < count; i++) {
    const next = step(offset, i);

    if (next === null || next === offset) break;
    offset = next;
  }

  return offset === start ? null : offset;
}

function stepMotion(
  input: MotionInput,
  step: (offset: number, index: number) => number | null,
  inclusive = false,
): MotionResult | null {
  const target = repeatStep(input.head, input.count, step);

  return target === null ? null : { target, inclusive };
}

/** `cw` on a non-blank acts like `ce`, but a caret already on a word end counts as the first step. */
function changeWordMotion(input: MotionInput, big: boolean): MotionResult {
  const first = wordEnd(input.text, input.head, big, true) ?? input.head;

  const rest = repeatStep(first, input.count - 1, (offset) =>
    wordEnd(input.text, offset, big, false),
  );

  return { target: rest ?? first, inclusive: true };
}

function verticalMotion(
  { text, head, goalColumn }: MotionInput,
  delta: number,
): MotionResult | null {
  const line = lineIndex(text, head);
  const targetLine = clampLine(text, line + delta);

  if (targetLine === line) return null;
  const column = goalColumn ?? head - lineStart(text, head);
  const start = lineStartAt(text, targetLine);
  const end = lineEnd(text, start);

  return {
    target: Math.min(start + column, Math.max(start, end - 1)),
    linewise: true,
    goalColumn: column,
  };
}

function lineMotion(text: string, index: number): MotionResult {
  return { target: firstNonBlank(text, lineStartAt(text, clampLine(text, index))), linewise: true };
}

const MOTIONS = {
  h: ({ text, head, count }) => {
    const target = moveCharacters(text, head, -count) ?? lineStart(text, head);

    return target === head ? null : { target };
  },
  l: ({ text, head, count }) => {
    const target = moveCharacters(text, head, count) ?? lineEnd(text, head);

    return target === head ? null : { target };
  },
  j: (input) => verticalMotion(input, input.count),
  k: (input) => verticalMotion(input, -input.count),
  w: (input) => stepMotion(input, (offset) => nextWordStart(input.text, offset, false)),
  W: (input) => stepMotion(input, (offset) => nextWordStart(input.text, offset, true)),
  b: (input) => stepMotion(input, (offset) => previousWordStart(input.text, offset, false)),
  B: (input) => stepMotion(input, (offset) => previousWordStart(input.text, offset, true)),
  e: (input) => stepMotion(input, (offset) => wordEnd(input.text, offset, false, false), true),
  E: (input) => stepMotion(input, (offset) => wordEnd(input.text, offset, true, false), true),
  "0": ({ text, head }) => ({ target: lineStart(text, head) }),
  "^": ({ text, head }) => ({ target: firstNonBlank(text, lineStart(text, head)) }),
  $: ({ text, head, count }) => {
    const start = lineStartAt(text, clampLine(text, lineIndex(text, head) + count - 1));

    return {
      target: Math.max(start, lineEnd(text, start) - 1),
      inclusive: true,
      goalColumn: Infinity,
    };
  },
  gg: ({ text, count, hasCount }) => lineMotion(text, hasCount ? count - 1 : 0),
  G: ({ text, count, hasCount }) => lineMotion(text, hasCount ? count - 1 : Infinity),
} satisfies Record<string, Motion>;

type MotionKey = keyof typeof MOTIONS;

function isMotionKey(keys: string): keys is MotionKey {
  return Object.hasOwn(MOTIONS, keys);
}

function isOperator(key: string | undefined): key is Operator {
  return key === "d" || key === "c" || key === "y";
}

function runMotion(
  ctx: Context,
  key: MotionKey,
  { count, hasCount }: Counted,
): MotionResult | null {
  return MOTIONS[key]({
    text: ctx.text,
    head: ctx.head,
    count,
    hasCount,
    goalColumn: ctx.state.goalColumn,
  });
}

/** `iw`/`aw` within the caret's line; null on an empty line. */
function wordObject(text: string, head: number, count: number, around: boolean): Range | null {
  const start = lineStart(text, head);
  const end = lineEnd(text, start);

  if (start === end) return null;

  const runEnd = (offset: number) => {
    let next = offset + 1;

    while (
      next < end &&
      (isBlank(text[next]) ? isBlank(text[offset]) : sameWord(text[next - 1], text[next], false))
    )
      next++;

    return next;
  };

  let from = head;

  while (
    from > start &&
    (isBlank(text[head]) ? isBlank(text[from - 1]) : sameWord(text[from - 1], text[from], false))
  )
    from--;
  let to = runEnd(from);
  const range = () => ({ from: graphemeStart(text, from), to: graphemeEnd(text, to - 1) });

  if (!around) {
    for (let i = 1; i < count && to < end; i++) to = runEnd(to);

    return range();
  }

  if (isBlank(text[head])) {
    if (to < end) to = runEnd(to);

    for (let i = 1; i < count && to < end; i++) {
      to = runEnd(to);

      if (to < end) to = runEnd(to);
    }

    return range();
  }

  for (let i = 0; i < count && to <= end; i++) {
    if (i > 0 && to < end) to = runEnd(to);

    if (to < end && isBlank(text[to])) to = runEnd(to);
  }

  if (!isBlank(text[to - 1])) {
    while (from > start && isBlank(text[from - 1])) from--;
  }

  return range();
}

// Parsing: [count] (operator [count] (motion | text object | operator) | motion | r<char> | command)

function readCount(keys: string) {
  const digits = /^[1-9]\d*/.exec(keys)?.[0];

  return digits === undefined
    ? { count: null, rest: keys }
    : { count: Math.min(Number(digits), MAX_COUNT), rest: keys.slice(digits.length) };
}

/** `gg` and the text objects need a second key. */
function needsMoreKeys(keys: string, objects: boolean) {
  return keys === "" || keys === "g" || (objects && (keys === "i" || keys === "a"));
}

function textObject(keys: string) {
  return keys === "iw" || keys === "aw" ? { around: keys === "aw" } : null;
}

function operatorTarget(keys: string, operator: Operator): OperatorTarget | null {
  if (keys === operator) return { kind: "line" };
  const object = textObject(keys);

  if (object) return { kind: "object", ...object };

  return isMotionKey(keys) ? { kind: "motion", key: keys } : null;
}

function parseCommand(keys: string, visual: boolean): Command {
  const { count: first, rest } = readCount(keys);
  const counted = { count: first ?? 1, hasCount: first !== null };
  const operator = rest[0];

  if (!visual && isOperator(operator)) {
    const { count: second, rest: targetKeys } = readCount(rest.slice(1));

    if (needsMoreKeys(targetKeys, true)) return { kind: "partial" };
    const target = operatorTarget(targetKeys, operator);
    const count = Math.min(counted.count * (second ?? 1), MAX_COUNT);
    const hasCount = counted.hasCount || second !== null;

    return target ? { kind: "operator", operator, target, count, hasCount } : { kind: "invalid" };
  }

  if (needsMoreKeys(rest, visual) || (!visual && rest === "r")) return { kind: "partial" };

  if (!visual && rest[0] === "r" && [...rest].length === 2)
    return { kind: "replace", char: rest.slice(1), ...counted };

  if (isMotionKey(rest)) return { kind: "motion", key: rest, ...counted };
  const object = visual ? textObject(rest) : null;

  if (object) return { kind: "object", ...object, ...counted };

  if ((visual ? VISUAL_COMMANDS : NORMAL_COMMANDS).has(rest))
    return { kind: "command", key: rest, ...counted };

  return { kind: "invalid" };
}

function wantsChar(pending: string) {
  return readCount(pending).rest === "r";
}

// Results

function result(
  state: VimState,
  next: Partial<VimState>,
  effects: Partial<Omit<VimResult, "state" | "handled">> = {},
): VimResult {
  return {
    state: { ...state, pending: "", goalColumn: null, ...next },
    handled: true,
    edit: null,
    copied: null,
    selection: null,
    history: null,
    ...effects,
  };
}

function unhandled(state: VimState): VimResult {
  return { state, handled: false, edit: null, copied: null, selection: null, history: null };
}

function collapsed(offset: number) {
  return { anchor: offset, head: offset };
}

function applyEdit(text: string, edit: Edit) {
  return text.slice(0, edit.from) + edit.text + text.slice(edit.to);
}

function normalAt(state: VimState, text: string, offset: number) {
  return result(
    state,
    { mode: "normal", visualAnchor: null },
    { selection: collapsed(clampCaret(text, offset)) },
  );
}

function editTo(
  ctx: Context,
  edit: Edit,
  mode: "normal" | "insert",
  caret: (text: string) => number,
  copy: { readonly copied: Range; readonly register: VimRegister } | null = null,
) {
  const text = applyEdit(ctx.text, edit);
  const offset = caret(text);
  const isNoop = edit.from === edit.to && edit.text === "";
  const register = copy?.register ?? ctx.state.register;

  return result(
    ctx.state,
    { mode, visualAnchor: null, register },
    {
      copied: copy?.copied ?? null,
      edit: isNoop ? null : edit,
      selection: collapsed(mode === "normal" ? clampCaret(text, offset) : offset),
    },
  );
}

// Operators

function lineRange(text: string, a: number, b: number): OperatorRange {
  const from = lineStart(text, Math.min(a, b));

  return { from, to: lineEnd(text, Math.max(a, b)), linewise: true };
}

function operatorRange(
  ctx: Context,
  operator: Operator,
  target: OperatorTarget,
  count: number,
  hasCount: boolean,
) {
  const { text, head } = ctx;

  if (target.kind === "line") {
    const last = lineStartAt(text, clampLine(text, lineIndex(text, head) + count - 1));

    return { range: lineRange(text, head, last), target: head };
  }

  if (target.kind === "object") {
    const object = wordObject(text, head, count, target.around);

    return object && { range: { ...object, linewise: false }, target: object.from };
  }

  const big = target.key === "W";

  const changeWord =
    operator === "c" &&
    (target.key === "w" || target.key === "W") &&
    !isBlank(text[head]) &&
    head < text.length;

  const motion = changeWord
    ? changeWordMotion({ text, head, count, hasCount, goalColumn: null }, big)
    : runMotion(ctx, target.key, { count, hasCount });

  if (motion === null) return null;

  if (motion.linewise)
    return { range: lineRange(text, head, motion.target), target: motion.target };

  const from = graphemeStart(text, Math.min(head, motion.target));
  let to = Math.max(head, motion.target);

  if (motion.inclusive && to < text.length && text[to] !== "\n") to = graphemeEnd(text, to);
  else to = graphemeStart(text, to);

  if ((target.key === "w" || target.key === "W") && !changeWord) {
    const start = lineStart(text, to);

    if (start > lineStart(text, head) && to <= firstNonBlank(text, start))
      to = Math.max(from, start - 1);
  }

  return { range: { from, to, linewise: false }, target: motion.target };
}

function applyOperator(
  ctx: Context,
  operator: Operator,
  range: OperatorRange,
  yankCaret: number,
): VimResult {
  const { text, state } = ctx;
  const { from, to, linewise } = range;
  const copied = { from, to };
  const register = { text: text.slice(from, to), linewise };

  if (!linewise && from === to) {
    return operator === "c"
      ? result(state, { mode: "insert", visualAnchor: null }, { selection: collapsed(from) })
      : normalAt(state, text, ctx.head);
  }

  if (operator === "y")
    return result(
      state,
      { mode: "normal", visualAnchor: null, register },
      { copied, selection: collapsed(clampCaret(text, yankCaret)) },
    );

  if (operator === "c")
    return editTo(ctx, { from, to, text: "" }, "insert", () => from, { copied, register });

  if (!linewise)
    return editTo(ctx, { from, to, text: "" }, "normal", () => from, { copied, register });

  if (to < text.length) {
    return editTo(
      ctx,
      { from, to: to + 1, text: "" },
      "normal",
      (next) => firstNonBlank(next, from),
      { copied, register },
    );
  }

  const start = Math.max(0, from - 1);

  return editTo(
    ctx,
    { from: start, to, text: "" },
    "normal",
    (next) => firstNonBlank(next, lineStart(next, start)),
    { copied, register },
  );
}

function runOperator(
  ctx: Context,
  operator: Operator,
  target: OperatorTarget,
  count: number,
  hasCount = false,
) {
  const resolved = operatorRange(ctx, operator, target, count, hasCount);

  if (resolved === null) return normalAt(ctx.state, ctx.text, ctx.head);
  const { range } = resolved;

  const keepsCaret =
    range.linewise && lineIndex(ctx.text, ctx.head) === lineIndex(ctx.text, range.from);

  return applyOperator(
    ctx,
    operator,
    range,
    keepsCaret ? ctx.head : range.linewise ? resolved.target : range.from,
  );
}

// Normal mode

function put(ctx: Context, before: boolean, count: number) {
  const { text, head, state } = ctx;
  const register = state.register;

  if (register === null) return normalAt(state, text, head);

  if (register.linewise) {
    const block = Array.from({ length: count }, () => register.text).join("\n");

    if (before) {
      const at = lineStart(text, head);

      return editTo(ctx, { from: at, to: at, text: `${block}\n` }, "normal", (next) =>
        firstNonBlank(next, at),
      );
    }

    const at = lineEnd(text, head);

    return editTo(ctx, { from: at, to: at, text: `\n${block}` }, "normal", (next) =>
      firstNonBlank(next, at + 1),
    );
  }

  const block = register.text.repeat(count);
  const at = before || head === lineEnd(text, head) ? head : graphemeEnd(text, head);

  return editTo(ctx, { from: at, to: at, text: block }, "normal", () =>
    block.includes("\n") ? at : at + block.length - 1,
  );
}

function insertAt(ctx: Context, offset: number, edit: Edit | null = null) {
  return result(ctx.state, { mode: "insert" }, { edit, selection: collapsed(offset) });
}

function normalCommand(ctx: Context, key: string, count: number): VimResult {
  const { text, head, state } = ctx;
  const start = lineStart(text, head);
  const end = lineEnd(text, head);
  const motion = (motionKey: MotionKey): OperatorTarget => ({ kind: "motion", key: motionKey });

  switch (key) {
    case "x":
      return runOperator(ctx, "d", motion("l"), count);
    case "X":
      return runOperator(ctx, "d", motion("h"), count);
    case "D":
      return runOperator(ctx, "d", motion("$"), count);
    case "C":
      return runOperator(ctx, "c", motion("$"), count);
    case "s":
      return runOperator(ctx, "c", motion("l"), count);
    case "S":
      return runOperator(ctx, "c", { kind: "line" }, count);
    case "Y":
      return runOperator(ctx, "y", { kind: "line" }, count);
    case "p":
    case "P":
      return put(ctx, key === "P", count);
    case "i":
      return insertAt(ctx, head);
    case "a":
      return insertAt(ctx, Math.min(graphemeEnd(text, head), end));
    case "I":
      return insertAt(ctx, firstNonBlank(text, start));
    case "A":
      return insertAt(ctx, end);
    case "o":
      return insertAt(ctx, end + 1, { from: end, to: end, text: "\n" });
    case "O":
      return insertAt(ctx, start, { from: start, to: start, text: "\n" });
    case "u":
      return result(state, {}, { history: { kind: "undo", count } });
    default:
      return result(
        state,
        { mode: key === "V" ? "visual-line" : "visual", visualAnchor: head },
        { selection: collapsed(head) },
      );
  }
}

function normalKey(ctx: Context, command: Command): VimResult {
  const { text, head, state } = ctx;

  switch (command.kind) {
    case "motion": {
      const motion = runMotion(ctx, command.key, command);

      if (motion === null) return result(state, {}, { selection: collapsed(head) });

      return result(
        state,
        { goalColumn: motion.goalColumn ?? null },
        { selection: collapsed(clampCaret(text, motion.target)) },
      );
    }

    case "operator":
      return runOperator(ctx, command.operator, command.target, command.count, command.hasCount);
    case "replace": {
      const to = moveCharacters(text, head, command.count);

      if (to === null) return normalAt(state, text, head);

      return editTo(
        ctx,
        { from: head, to, text: command.char.repeat(command.count) },
        "normal",
        () => head + (command.count - 1) * command.char.length,
      );
    }

    case "command":
      return normalCommand(ctx, command.key, command.count);
    default:
      return normalAt(state, text, head);
  }
}

// Visual mode

function visualRange(ctx: Context, anchor: number): OperatorRange {
  const { text, head, state } = ctx;
  const from = Math.min(anchor, head);
  const last = Math.max(anchor, head);

  if (state.mode === "visual-line") return lineRange(text, from, last);

  return { from, to: graphemeEnd(text, last), linewise: false };
}

function replaceSelection(ctx: Context, range: OperatorRange, count: number) {
  const { text, state } = ctx;
  const register = state.register;

  if (register === null) return normalAt(state, text, range.from);

  const block = register.linewise
    ? Array.from({ length: count }, () => register.text).join("\n")
    : register.text.repeat(count);

  const insert = register.linewise && !range.linewise ? `\n${block}\n` : block;

  const caret = (next: string) =>
    range.linewise || register.linewise
      ? firstNonBlank(next, range.linewise ? range.from : range.from + 1)
      : range.from + Math.max(0, insert.length - 1);

  return editTo(ctx, { from: range.from, to: range.to, text: insert }, "normal", caret, {
    copied: { from: range.from, to: range.to },
    register: { text: text.slice(range.from, range.to), linewise: range.linewise },
  });
}

function visualKey(ctx: Context, command: Command): VimResult {
  const { text, head, state } = ctx;
  const anchor = Math.min(state.visualAnchor ?? head, text.length);

  const select = (nextHead: number, next: Partial<VimState> = {}) =>
    result(
      state,
      { visualAnchor: anchor, ...next },
      { selection: { anchor: next.visualAnchor ?? anchor, head: nextHead } },
    );

  switch (command.kind) {
    case "motion": {
      const motion = runMotion(ctx, command.key, command);

      if (motion === null) return select(head);

      return select(clampCaret(text, motion.target), { goalColumn: motion.goalColumn ?? null });
    }

    case "object": {
      const object = wordObject(text, head, command.count, command.around);

      if (object === null) return select(head);

      return select(graphemeStart(text, Math.max(object.from, object.to - 1)), {
        mode: "visual",
        visualAnchor: object.from,
      });
    }

    case "command":
      break;
    default:
      return select(head);
  }

  const range = visualRange(ctx, anchor);

  switch (command.key) {
    case "d":
    case "x":
      return applyOperator(ctx, "d", range, range.from);
    case "c":
    case "s":
      return applyOperator(ctx, "c", range, range.from);
    case "y":
      return applyOperator(ctx, "y", range, Math.min(anchor, head));
    case "p":
    case "P":
      return replaceSelection(ctx, range, command.count);
    case "o":
      return select(anchor, { visualAnchor: head });
    default: {
      const mode = command.key === "V" ? "visual-line" : "visual";

      return mode === state.mode ? normalAt(state, text, head) : select(head, { mode });
    }
  }
}

// Entry point

const KEY_ALIASES = new Map([
  ["Backspace", "h"],
  ["Delete", "x"],
]);

function escape(state: VimState, view: VimTextView): VimResult {
  if (state.mode === "insert") {
    const head = view.head > lineStart(view.text, view.head) ? view.head - 1 : view.head;

    return normalAt(state, view.text, head);
  }

  if (state.mode === "normal")
    return state.pending === ""
      ? unhandled(state)
      : result(state, { goalColumn: state.goalColumn });

  return normalAt(state, view.text, view.head);
}

export function vimKeyDown(state: VimState, key: VimKey, view: VimTextView): VimResult {
  if (state.mode === "insert") {
    return key.key === "Escape" && !key.metaKey && !key.ctrlKey && !key.altKey
      ? escape(state, view)
      : unhandled(state);
  }

  if (MODIFIER_KEYS.has(key.key)) return unhandled(state);
  const cleared = { ...state, pending: "", goalColumn: null };

  if (key.metaKey || key.altKey) return unhandled(cleared);

  if (key.ctrlKey) {
    if (state.mode !== "normal" || key.key !== "r") return unhandled(cleared);

    return result(
      state,
      {},
      { history: { kind: "redo", count: readCount(state.pending).count ?? 1 } },
    );
  }

  if (key.key === "Escape") return escape(state, view);

  const alias = KEY_ALIASES.get(key.key);

  if (alias && wantsChar(state.pending)) return result(state, { goalColumn: state.goalColumn });
  const char = alias ?? key.key;

  if ([...char].length !== 1) return unhandled(cleared);

  const keys = state.pending + char;
  const visual = state.mode !== "normal";
  const command = parseCommand(keys, visual);

  if (command.kind === "partial")
    return result(state, { pending: keys, goalColumn: state.goalColumn });

  const ctx = { state, text: view.text, head: clampCaret(view.text, view.head) };

  return visual ? visualKey(ctx, command) : normalKey(ctx, command);
}
