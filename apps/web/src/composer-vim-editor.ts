import { Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Fragment, Slice, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import {
  graphemeEnd,
  graphemeStart,
  type VimMode,
  type VimResult,
  type VimTextView,
} from "~/composer-vim";

const OBJECT = "￼";

export interface ComposerVimDocView {
  readonly text: string;
  toPos(offset: number): number;
  toOffset(pos: number): number;
}

/** Nodes a "￼" of the register stands for, in order; null for one that cannot be pasted inline. */
export type ComposerVimRegisterNodes = ReadonlyArray<ProseMirrorNode | null>;

interface Line {
  readonly offset: number;
  /** Position of the line's first character. */
  readonly pos: number;
  readonly size: number;
}

const lastIndexAtOrBefore = (lines: ReadonlyArray<Line>, value: number, key: "offset" | "pos") => {
  let low = 0;
  let high = lines.length - 1;

  while (low < high) {
    const middle = (low + high + 1) >> 1;

    if (lines[middle]![key] <= value) low = middle;
    else high = middle - 1;
  }

  return low;
};

const views = new WeakMap<ProseMirrorNode, ComposerVimDocView>();

/** Textblocks joined by "\n"; a hard break is "\n" too and every other inline leaf is one "￼". */
export function composerVimDocView(doc: ProseMirrorNode): ComposerVimDocView {
  const cached = views.get(doc);

  if (cached) return cached;
  const lines: Line[] = [];
  let text = "";

  doc.descendants((node, pos) => {
    if (!node.isTextblock && !node.isLeaf) return true;

    if (lines.length > 0) text += "\n";
    let line = "";

    if (node.isTextblock) {
      node.forEach((child) => {
        line += child.isText ? child.text : child.type.name === "hardBreak" ? "\n" : OBJECT;
      });
    } else {
      // A block leaf, such as a rule, is a line of one object; its offsets are its edges.
      line = OBJECT;
    }

    lines.push({ offset: text.length, pos: node.isTextblock ? pos + 1 : pos, size: line.length });
    text += line;

    return false;
  });

  const view: ComposerVimDocView = {
    text,
    toPos: (offset) => {
      if (lines.length === 0) return 0;
      const line = lines[lastIndexAtOrBefore(lines, offset, "offset")]!;

      return line.pos + Math.max(0, Math.min(offset - line.offset, line.size));
    },
    toOffset: (pos) => {
      if (lines.length === 0 || pos < lines[0]!.pos) return 0;
      const line = lines[lastIndexAtOrBefore(lines, pos, "pos")]!;

      return line.offset + Math.min(pos - line.pos, line.size);
    },
  };

  views.set(doc, view);

  return view;
}

const lineStart = (text: string, offset: number) =>
  offset <= 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;

function lineEnd(text: string, offset: number) {
  const end = text.indexOf("\n", offset);

  return end === -1 ? text.length : end;
}

const isVisual = (mode: VimMode) => mode === "visual" || mode === "visual-line";

/** The machine's view of the editor; a visual selection shown to head + 1 reads back inclusive. */
export function composerVimTextView(
  state: EditorState,
  doc: ComposerVimDocView,
  mode: VimMode,
): VimTextView {
  let anchor = doc.toOffset(state.selection.anchor);
  let head = doc.toOffset(state.selection.head);

  // Visual line shows whole lines, so an end on an empty line must not read back onto the line above.
  const floor = (offset: number) => (mode === "visual-line" ? lineStart(doc.text, offset) : 0);

  if (isVisual(mode)) {
    if (head > anchor) head = Math.max(floor(head), graphemeStart(doc.text, head - 1));
    else if (anchor > head) anchor = Math.max(floor(anchor), graphemeStart(doc.text, anchor - 1));
  }

  return { text: doc.text, anchor, head };
}

function registerNodes(doc: ProseMirrorNode, from: number, to: number): ComposerVimRegisterNodes {
  const nodes: Array<ProseMirrorNode | null> = [];
  doc.nodesBetween(from, to, (node) => {
    if (!node.isLeaf || node.isText || node.type.name === "hardBreak") return true;
    nodes.push(node.isInline ? node : null);

    return false;
  });

  return nodes;
}

/** Applies one machine result: its edit, the register's rich nodes, and its selection. */
export function composerVimTransaction(
  state: EditorState,
  doc: ComposerVimDocView,
  result: VimResult,
  register: ComposerVimRegisterNodes,
) {
  const { edit, copied, selection } = result;
  const tr = state.tr;

  const nextRegister = copied
    ? registerNodes(state.doc, doc.toPos(copied.from), doc.toPos(copied.to))
    : register;

  if (edit) {
    const from = doc.toPos(edit.from);
    const to = doc.toPos(edit.to);
    const $from = state.doc.resolve(from);
    // One Vim command is one undo step.
    closeHistory(tr);

    if (!edit.text.includes(OBJECT) && !edit.text.includes("\n")) {
      if (edit.text) tr.insertText(edit.text, from, to);
      else {
        const $to = state.doc.resolve(to);
        const depth = $from.sharedDepth(to) + 1;

        // Joining textblocks would pull the first item out of a following list.
        if (
          depth <= $from.depth &&
          depth <= $to.depth &&
          from - $from.start(depth) === $from.depth - depth &&
          to - $to.start(depth) === $to.depth - depth
        ) {
          tr.delete($from.before(depth), $to.before(depth));
        } else tr.delete(from, to);
      }
    } else if ($from.parent.type.spec.code && $from.sameParent(state.doc.resolve(to))) {
      tr.insertText(edit.text.replaceAll(OBJECT, ""), from, to);
    } else {
      let pasted = 0;

      const inline = (line: string) =>
        line.split(OBJECT).flatMap((part, index) => {
          const node =
            index > 0 && register.length > 0 ? register[pasted++ % register.length] : null;

          return [...(node ? [node] : []), ...(part ? [state.schema.text(part)] : [])];
        });

      const lines = edit.text.split("\n").map(inline);

      if (lines.length === 1) {
        tr.replaceWith(from, to, lines[0]!);
      } else {
        const paragraph = state.schema.nodes.paragraph!;
        const blocks = Fragment.from(lines.map((content) => paragraph.create(null, content)));
        tr.replace(from, to, new Slice(blocks, 1, 1));
      }
    }
  }

  if (selection) {
    const after = tr.docChanged ? composerVimDocView(tr.doc) : doc;
    let { anchor, head } = selection;

    if (result.state.mode === "visual-line") {
      const start = lineStart(after.text, Math.min(anchor, head));
      const end = lineEnd(after.text, Math.max(anchor, head));
      [anchor, head] = head >= anchor ? [start, end] : [end, start];
    } else if (result.state.mode === "visual") {
      if (head >= anchor) head = graphemeEnd(after.text, head);
      else anchor = graphemeEnd(after.text, anchor);
    }

    tr.setSelection(
      TextSelection.between(tr.doc.resolve(after.toPos(anchor)), tr.doc.resolve(after.toPos(head))),
    );
  }

  return { tr, register: nextRegister };
}

const VimModeKey = new PluginKey<VimMode>("composer-vim-mode");

export const composerVimBlocksInput = (state: EditorState) =>
  (VimModeKey.getState(state) ?? "insert") !== "insert";

export const setComposerVimMode = (tr: Transaction, mode: VimMode) => tr.setMeta(VimModeKey, mode);

/** Normal mode draws a block over the character at the caret, or a box where there is none. */
export const ComposerVimCursorExtension = Extension.create({
  name: "composer-vim-cursor",
  addProseMirrorPlugins() {
    return [
      new Plugin<VimMode>({
        key: VimModeKey,
        state: {
          init: () => "insert",
          apply: (tr, mode) => tr.getMeta(VimModeKey) ?? mode,
        },
        // IMEs can mutate the DOM even when beforeinput is not cancelable.
        filterTransaction: (tr, state) =>
          !tr.docChanged || !tr.getMeta("composition") || !composerVimBlocksInput(state),
        props: {
          decorations: (state) => {
            if (VimModeKey.getState(state) !== "normal" || !state.selection.empty) return null;
            const { $head } = state.selection;
            const next = $head.nodeAfter;

            const onCharacter =
              $head.parent.inlineContent &&
              next !== null &&
              next.type.name !== "hardBreak" &&
              !next.text?.startsWith("\n");

            return DecorationSet.create(state.doc, [
              onCharacter
                ? Decoration.inline(
                    $head.pos,
                    $head.pos + (next.text ? graphemeEnd(next.text, 0) : 1),
                    { class: "composer-vim-cursor" },
                  )
                : Decoration.widget($head.pos, cursorWidget, { key: "composer-vim-cursor" }),
            ]);
          },
        },
      }),
    ];
  },
});

function cursorWidget() {
  const box = document.createElement("span");
  box.className = "composer-vim-cursor composer-vim-cursor-empty";

  return box;
}
