import { getSchema, Node } from "@tiptap/core";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import type { VimMode, VimResult } from "./composer-vim";
import {
  composerVimDocView,
  composerVimTextView,
  composerVimTransaction,
  type ComposerVimRegisterNodes,
} from "./composer-vim-editor";

const Mention = Node.create({
  name: "composer-mention",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({ path: { default: "" } }),
});

const schema = getSchema([StarterKit, Mention]);
const mention = (path: string) => schema.node("composer-mention", { path });

const text = (value: string) => schema.text(value);

function stateOf(...paragraphs: Array<Array<ReturnType<typeof mention>>>) {
  const doc = schema.node(
    "doc",
    null,
    paragraphs.map((parts) => schema.node("paragraph", null, parts)),
  );

  return EditorState.create({ schema, doc });
}

function result(
  partial: Partial<Pick<VimResult, "edit" | "copied" | "selection">>,
  mode: VimMode = "normal",
): VimResult {
  return {
    state: { mode, pending: "", register: null, visualAnchor: null, goalColumn: null },
    handled: true,
    edit: null,
    copied: null,
    selection: null,
    history: null,
    ...partial,
  };
}

function run(state: EditorState, vim: VimResult, register: ComposerVimRegisterNodes = []) {
  const applied = composerVimTransaction(state, composerVimDocView(state.doc), vim, register);
  const next = state.apply(applied.tr);
  const view = composerVimDocView(next.doc);

  return {
    state: next,
    register: applied.register,
    text: view.text,
    anchor: view.toOffset(next.selection.anchor),
    head: view.toOffset(next.selection.head),
  };
}

describe("composerVimDocView", () => {
  it("joins paragraphs with newlines and shows atoms as one object character", () => {
    const view = composerVimDocView(
      stateOf([text("ab")], [], [text("x"), mention("a"), text("y")]).doc,
    );

    expect(view.text).toBe("ab\n\nx￼y");
  });

  it("round-trips every offset through positions", () => {
    const view = composerVimDocView(
      stateOf([text("ab")], [], [text("x"), mention("a"), text("y")]).doc,
    );

    for (let offset = 0; offset <= view.text.length; offset += 1) {
      expect(view.toOffset(view.toPos(offset))).toBe(offset);
    }

    // doc: <p>ab</p><p></p><p>x@y</p>
    expect([0, 2, 3, 4, 5, 7].map(view.toPos)).toEqual([1, 3, 5, 7, 8, 10]);
  });

  it("clamps positions between blocks to the nearest line end", () => {
    const view = composerVimDocView(stateOf([text("ab")], [text("c")]).doc);

    expect(view.toOffset(0)).toBe(0);
    expect(view.toOffset(4)).toBe(2);
    expect(view.toOffset(99)).toBe(4);
  });
});

describe("composerVimTransaction", () => {
  it("joins lines when a delete crosses a paragraph boundary", () => {
    const next = run(
      stateOf([text("ab")], [text("cd")]),
      result({ edit: { from: 1, to: 4, text: "" }, selection: { anchor: 1, head: 1 } }),
    );

    expect(next.text).toBe("ad");
    expect(next.state.doc.childCount).toBe(1);
    expect(next.head).toBe(1);
  });

  it("deletes a whole paragraph above a list without unwrapping its first item", () => {
    const paragraph = (value: string) => schema.node("paragraph", null, text(value));

    const list = schema.node("bulletList", null, [
      schema.node("listItem", null, paragraph("first")),
      schema.node("listItem", null, paragraph("second")),
    ]);

    const doc = schema.node("doc", null, [paragraph("intro"), list]);

    const next = run(
      EditorState.create({ doc }),
      result({
        edit: { from: 0, to: 6, text: "" },
        selection: { anchor: 0, head: 0 },
      }),
    );

    expect(next.state.doc.eq(schema.node("doc", null, list))).toBe(true);
    expect(next.head).toBe(0);
  });

  it("splits paragraphs for inserted newlines", () => {
    const next = run(
      stateOf([text("xy")]),
      result({ edit: { from: 1, to: 1, text: "a\nb" }, selection: { anchor: 3, head: 3 } }),
    );

    expect(next.text).toBe("xa\nby");
    expect(next.state.doc.childCount).toBe(2);
    expect(next.head).toBe(3);
  });

  it("keeps atoms in a linewise yank and paste", () => {
    const state = stateOf([text("a"), mention("file.ts"), text("b")], [text("c")]);
    const yank = run(state, result({ copied: { from: 0, to: 3 } }));

    const pasted = run(
      yank.state,
      result({ edit: { from: 5, to: 5, text: "\na￼b" }, selection: { anchor: 6, head: 6 } }),
      yank.register,
    );

    expect(pasted.text).toBe("a￼b\nc\na￼b");
    const lastLine = pasted.state.doc.lastChild!;

    expect(lastLine.child(1).type.name).toBe("composer-mention");
    expect(lastLine.child(1).attrs.path).toBe("file.ts");
  });

  it("cycles register atoms for repeated pastes and drops them with an empty register", () => {
    const state = stateOf([text("x")]);
    const atoms = [mention("a")];

    const repeated = run(
      state,
      result({ edit: { from: 1, to: 1, text: "￼￼" }, selection: null }),
      atoms,
    );

    expect(repeated.text).toBe("x￼￼");
    expect(run(state, result({ edit: { from: 1, to: 1, text: "-￼-" } })).text).toBe("x--");
  });

  it("shows a visual selection inclusively and reads it back the same", () => {
    const next = run(
      stateOf([text("abcd")]),
      result({ selection: { anchor: 3, head: 1 } }, "visual"),
    );

    expect([next.anchor, next.head]).toEqual([4, 1]);

    const forward = run(
      stateOf([text("abcd")]),
      result({ selection: { anchor: 1, head: 2 } }, "visual"),
    );

    const view = composerVimDocView(forward.state.doc);

    expect([forward.anchor, forward.head]).toEqual([1, 3]);
    expect(composerVimTextView(forward.state, view, "visual")).toEqual({
      text: "abcd",
      anchor: 1,
      head: 2,
    });
  });

  it("pastes the register's atoms over a visual selection and keeps the replaced ones", () => {
    const state = stateOf([mention("a"), text(" "), mention("b")]);

    const next = run(
      state,
      result({ edit: { from: 2, to: 3, text: "￼" }, copied: { from: 2, to: 3 } }),
      [mention("a")],
    );

    expect(next.state.doc.firstChild!.child(2).attrs.path).toBe("a");
    expect(next.register.map((node) => node?.attrs.path)).toEqual(["b"]);
  });

  it("shows visual line as whole lines and reads the head back on its own line", () => {
    const state = stateOf([text("ab")], [], [text("cd")]);

    const down = run(state, result({ selection: { anchor: 1, head: 3 } }, "visual-line"));

    expect([down.anchor, down.head]).toEqual([0, 3]);
    expect(
      composerVimTextView(down.state, composerVimDocView(down.state.doc), "visual-line"),
    ).toMatchObject({ head: 3 });

    const both = run(state, result({ selection: { anchor: 1, head: 4 } }, "visual-line"));

    expect([both.anchor, both.head]).toEqual([0, 6]);
  });

  it("places a collapsed caret in offsets of the edited text", () => {
    const state = stateOf([text("one two")]);

    const moved = state.apply(
      state.tr.setSelection(
        TextSelection.create(state.doc, composerVimDocView(state.doc).toPos(4)),
      ),
    );

    const next = run(
      moved,
      result({ edit: { from: 0, to: 4, text: "" }, selection: { anchor: 0, head: 0 } }),
    );

    expect(next.text).toBe("two");
    expect([next.anchor, next.head]).toEqual([0, 0]);
  });
});
