import { describe, expect, it } from "vite-plus/test";

import {
  INITIAL_VIM_STATE,
  vimKeyDown,
  type VimKey,
  type VimResult,
  type VimState,
} from "./composer-vim";

const OBJ = "￼";

const NAMED_KEYS = new Map<string, Partial<VimKey>>([
  ["<Esc>", { key: "Escape" }],
  ["<BS>", { key: "Backspace" }],
  ["<Del>", { key: "Delete" }],
  ["<CR>", { key: "Enter" }],
  ["<Tab>", { key: "Tab" }],
  ["<Left>", { key: "ArrowLeft" }],
  ["<Shift>", { key: "Shift" }],
  ["<C-r>", { key: "r", ctrlKey: true }],
  ["<C-c>", { key: "c", ctrlKey: true }],
  ["<M-v>", { key: "v", metaKey: true }],
  ["<A-x>", { key: "x", altKey: true }],
]);

function toKey(token: string): VimKey {
  return { key: token, ctrlKey: false, metaKey: false, altKey: false, ...NAMED_KEYS.get(token) };
}

function tokens(keys: string) {
  return keys.match(/<[^>]+>|./gu) ?? [];
}

/** Drives keys from "text with | caret"; unhandled printable keys in insert mode type as an editor would. */
function run(start: string, keys: string, initial: Partial<VimState> = {}) {
  let text = start.replace("|", "");
  let head = start.indexOf("|");
  let anchor = head;
  let state: VimState = { ...INITIAL_VIM_STATE, mode: "normal", ...initial };
  let last: VimResult | null = null;

  for (const token of tokens(keys)) {
    const key = toKey(token);
    const result = vimKeyDown(state, key, { text, anchor, head });

    if (result.edit) {
      text = text.slice(0, result.edit.from) + result.edit.text + text.slice(result.edit.to);
    }

    if (result.selection) {
      anchor = result.selection.anchor;
      head = result.selection.head;
    } else if (!result.handled && result.state.mode === "insert" && token.length === 1) {
      text = text.slice(0, head) + token + text.slice(head);
      head += 1;
      anchor = head;
    }

    state = result.state;
    last = result;
  }

  return {
    view: `${text.slice(0, head)}|${text.slice(head)}`,
    text,
    anchor,
    head,
    state,
    last: last!,
  };
}

const view = (start: string, keys: string, initial?: Partial<VimState>) =>
  run(start, keys, initial).view;

describe("composer vim: modes and key ownership", () => {
  it("starts in insert mode and lets every key but Escape through", () => {
    expect(INITIAL_VIM_STATE.mode).toBe("insert");
    const result = vimKeyDown(INITIAL_VIM_STATE, toKey("x"), { text: "ab", anchor: 1, head: 1 });
    expect(result.handled).toBe(false);
    expect(result.state).toBe(INITIAL_VIM_STATE);
    expect(view("ab|", "cd", { mode: "insert" })).toBe("abcd|");
  });

  it("moves, replaces and deletes whole graphemes", () => {
    expect(view("Hi 👋|", "<Esc>x", { mode: "insert" })).toBe("Hi| ");
    expect(view("|👩‍💻é!", "2x")).toBe("|!");
    expect(view("|a👋b", "lrx")).toBe("a|xb");
    expect(view("|a👋b", "vld")).toBe("|b");
  });

  it("Escape from insert moves the caret one left unless at line start", () => {
    const left = run("abc|", "<Esc>", { mode: "insert" });
    expect(left.view).toBe("ab|c");
    expect(left.state.mode).toBe("normal");
    expect(left.last.handled).toBe(true);
    expect(view("abc\n|def", "<Esc>", { mode: "insert" })).toBe("abc\n|def");
    expect(view("|", "<Esc>", { mode: "insert" })).toBe("|");
  });

  it("Escape in normal clears pending, and is not handled when idle", () => {
    const pending = run("a|bc", "2d<Esc>");
    expect(pending.last.handled).toBe(true);
    expect(pending.state.pending).toBe("");
    expect(run("a|bc", "<Esc>").last.handled).toBe(false);
    expect(view("a|bc", "d<Esc>x")).toBe("a|c");
  });

  it("keeps pending across a modifier-only keydown", () => {
    const result = run("|foo bar baz", "d<Shift>W");
    expect(result.view).toBe("|bar baz");
  });

  it.each(["<M-v>", "<A-x>", "<CR>", "<Tab>", "<Left>", "<C-c>"])(
    "does not handle %s in normal mode",
    (token) => {
      const result = run("a|bc", `d${token}`);
      expect(result.last.handled).toBe(false);
      expect(result.last.edit).toBeNull();
      expect(result.state.pending).toBe("");
    },
  );

  it("swallows unknown printable keys and clears pending", () => {
    const result = run("a|bc", "dQ");
    expect(result.last.handled).toBe(true);
    expect(result.last.edit).toBeNull();
    expect(result.state.pending).toBe("");
    expect(run("a|bc", "Z").last.handled).toBe(true);
    expect(run("a|bc", "Z").text).toBe("abc");
  });

  it("records pending keys of an incomplete command", () => {
    expect(run("|abc", "2").state.pending).toBe("2");
    expect(run("|abc", "2d3").state.pending).toBe("2d3");
    expect(run("|abc", "g").state.pending).toBe("g");
    expect(run("|abc", "di").state.pending).toBe("di");
    expect(run("|abc", "r").state.pending).toBe("r");
  });

  it("clamps a caret past the line end before acting", () => {
    expect(view("abc|\ndef", "x")).toBe("a|b\ndef");
    expect(view("abc|", "h")).toBe("a|bc");
  });

  it("Backspace moves left like h", () => {
    expect(view("ab|c", "<BS>")).toBe("a|bc");
    expect(view("ab|c", "r<BS>x")).toBe("a|b");
  });

  it("Delete deletes like x", () => {
    expect(view("a|bc", "<Del>")).toBe("a|c");
    expect(view("a|bc", "2<Del>")).toBe("|a");
  });
});

describe("composer vim: motions", () => {
  it("h and l stay on the line, with counts", () => {
    expect(view("ab|cd", "h")).toBe("a|bcd");
    expect(view("ab|cd", "5h")).toBe("|abcd");
    expect(view("a\nb|cd", "h")).toBe("a\n|bcd");
    expect(view("ab|cd", "l")).toBe("abc|d");
    expect(view("ab|cd", "9l")).toBe("abc|d");
    expect(view("abc|d\nx", "l")).toBe("abc|d\nx");
  });

  it("w moves over words, punctuation, whitespace runs and lines", () => {
    expect(view("|foo bar", "w")).toBe("foo |bar");
    expect(view("|foo.bar", "w")).toBe("foo|.bar");
    expect(view("foo|.bar", "w")).toBe("foo.|bar");
    expect(view("|foo   bar", "w")).toBe("foo   |bar");
    expect(view("fo|o\n  bar", "w")).toBe("foo\n  |bar");
    expect(view("fo|o\n\nbar", "w")).toBe("foo\n|\nbar");
    expect(view("|foo bar baz", "2w")).toBe("foo bar |baz");
    expect(view("foo b|ar", "w")).toBe("foo ba|r");
    expect(view(`|a${OBJ}${OBJ}b`, "w")).toBe(`a|${OBJ}${OBJ}b`);
    expect(view(`a|${OBJ}${OBJ}b`, "w")).toBe(`a${OBJ}|${OBJ}b`);
  });

  it("b moves back to word starts", () => {
    expect(view("foo ba|r", "b")).toBe("foo |bar");
    expect(view("foo |bar", "b")).toBe("|foo bar");
    expect(view("foo.|bar", "b")).toBe("foo|.bar");
    expect(view("foo\n\n|bar", "b")).toBe("foo\n|\nbar");
    expect(view("foo bar b|az", "3b")).toBe("|foo bar baz");
    expect(view("|foo", "b")).toBe("|foo");
  });

  it("e moves to word ends", () => {
    expect(view("|foo bar", "e")).toBe("fo|o bar");
    expect(view("fo|o bar", "e")).toBe("foo ba|r");
    expect(view("|foo.bar", "e")).toBe("fo|o.bar");
    expect(view("fo|o\n\n bar", "e")).toBe("foo\n\n ba|r");
    expect(view("|a b c", "2e")).toBe("a b |c");
  });

  it("W B E treat punctuation as part of a WORD", () => {
    expect(view("|foo.bar baz", "W")).toBe("foo.bar |baz");
    expect(view("foo.bar b|az", "B")).toBe("foo.bar |baz");
    expect(view("foo.bar |baz", "B")).toBe("|foo.bar baz");
    expect(view("|foo.bar baz", "E")).toBe("foo.ba|r baz");
    expect(view("|a.b c.d e", "2W")).toBe("a.b c.d |e");
  });

  it("0 ^ $ on plain, indented and empty lines", () => {
    expect(view("x\n  ab|c", "0")).toBe("x\n|  abc");
    expect(view("x\n  ab|c", "^")).toBe("x\n  |abc");
    expect(view("x\n|  abc", "$")).toBe("x\n  ab|c");
    expect(view("x\n|\ny", "0")).toBe("x\n|\ny");
    expect(view("x\n|\ny", "^")).toBe("x\n|\ny");
    expect(view("x\n|\ny", "$")).toBe("x\n|\ny");
    expect(view("|ab\ncd\nef", "2$")).toBe("ab\nc|d\nef");
    expect(view("a|b   ", "^")).toBe("|ab   ");
    expect(view("  |  ", "^")).toBe("   | ");
  });

  it("gg and G go to lines, with counts", () => {
    expect(view("  a\nb\nc|c", "gg")).toBe("  |a\nb\ncc");
    expect(view("a|a\nb\n  c", "G")).toBe("aa\nb\n  |c");
    expect(view("a\nb\n|c", "2gg")).toBe("a\n|b\nc");
    expect(view("|a\nb\nc", "2G")).toBe("a\n|b\nc");
    expect(view("|a\nb\nc", "9G")).toBe("a\nb\n|c");
  });

  it("j and k keep the goal column over shorter lines", () => {
    expect(view("abc|d\nx\nabcdef", "j")).toBe("abcd\n|x\nabcdef");
    expect(view("abc|d\nx\nabcdef", "jj")).toBe("abcd\nx\nabc|def");
    expect(view("abc|d\nx\nabcdef", "2j")).toBe("abcd\nx\nabc|def");
    expect(view("abcd\nx\nabc|def", "kk")).toBe("abc|d\nx\nabcdef");
    expect(view("a|b\n\ncd", "jj")).toBe("ab\n\nc|d");
    expect(view("a|bc\nx", "$jk")).toBe("ab|c\nx");
    expect(view("ab|c", "j")).toBe("ab|c");
    expect(view("|a\nb", "9j")).toBe("a\n|b");
    expect(run("a|bc\nx", "jhk").view).toBe("|abc\nx");
  });
});

describe("composer vim: operators", () => {
  it("d with motions and counts on both sides", () => {
    expect(view("|foo bar baz", "dw")).toBe("|bar baz");
    expect(view("|a b c d e f g h", "2d3w")).toBe("|g h");
    expect(view("|a b c d", "d2w")).toBe("|c d");
    expect(view("foo b|ar", "db")).toBe("foo |ar");
    expect(view("|foo bar", "de")).toBe("| bar");
    expect(view("ab|cd", "d$")).toBe("a|b");
    expect(view("ab|cd", "d0")).toBe("|cd");
    expect(view("  ab|cd", "d^")).toBe("  |cd");
    expect(view("ab|cd", "dl")).toBe("ab|d");
    expect(view("ab|cd", "dh")).toBe("a|cd");
  });

  it("dw stops at the line end", () => {
    expect(view("foo |bar\nbaz", "dw")).toBe("foo| \nbaz");
    expect(view("foo|  \nbaz", "dw")).toBe("fo|o\nbaz");
  });

  it("linewise d with j k G gg", () => {
    expect(view("a\nb|b\nc\nd", "dj")).toBe("a\n|d");
    expect(view("a\nb|b\nc", "dk")).toBe("|c");
    expect(view("a\n|b\nc", "dG")).toBe("|a");
    expect(view("a\n|b\nc", "dgg")).toBe("|c");
    expect(view("a\n|b", "dj")).toBe("a\n|b");
  });

  it("dd on first, middle, last and only line, with counts", () => {
    const first = run("|a\nb\nc", "dd");
    expect(first.view).toBe("|b\nc");
    expect(first.state.register).toEqual({ text: "a", linewise: true });
    expect(first.last.copied).toEqual({ from: 0, to: 1 });
    expect(view("a\n|b\nc", "dd")).toBe("a\n|c");
    expect(view("a\nb\n|c", "dd")).toBe("a\n|b");
    expect(view("a\n  b\n|c", "dd")).toBe("a\n  |b");
    expect(view("a|bc", "dd")).toBe("|");
    expect(view("|a\nb\nc", "2dd")).toBe("|c");
    expect(view("a\n|b\nc", "9dd")).toBe("|a");
  });

  it("c with motions enters insert where Vim does", () => {
    const changed = run("foo |bar baz", "cwqux<Esc>");
    expect(changed.view).toBe("foo qu|x baz");
    expect(changed.state.register).toEqual({ text: "bar", linewise: false });
    expect(view("foo b|ar baz", "cwX")).toBe("foo bX| baz");
    expect(view("fo|o bar", "cwX")).toBe("foX| bar");
    expect(view("foo|   bar", "cwX")).toBe("fooX|bar");
    expect(view("|a b c", "c2wX")).toBe("X| c");
    expect(view("ab|cd", "c$X")).toBe("abX|");
    const insert = run("foo |bar", "ciw");
    expect(insert.state.mode).toBe("insert");
    expect(insert.view).toBe("foo |");
  });

  it("cc clears the line and enters insert", () => {
    expect(view("a\nb|b\nc", "ccX")).toBe("a\nX|\nc");
    expect(view("a\n|b\nc", "2ccX")).toBe("a\nX|");
    expect(run("a\n|b", "cc").state.register).toEqual({ text: "b", linewise: true });
  });

  it("y yanks without editing and moves to the range start", () => {
    const yanked = run("foo b|ar", "yb");
    expect(yanked.view).toBe("foo |bar");
    expect(yanked.text).toBe("foo bar");
    expect(yanked.state.register).toEqual({ text: "b", linewise: false });
    expect(yanked.last.copied).toEqual({ from: 4, to: 5 });
    expect(run("|foo bar", "yw").state.register).toEqual({ text: "foo ", linewise: false });
    expect(run("foo b|ar", "yiw").view).toBe("foo |bar");
  });

  it("yy and Y yank lines and keep the caret", () => {
    const line = run("a\nb|c\nd", "yy");
    expect(line.view).toBe("a\nb|c\nd");
    expect(line.state.register).toEqual({ text: "bc", linewise: true });
    expect(run("|a\nb\nc", "2yy").state.register).toEqual({ text: "a\nb", linewise: true });
    expect(run("a\n|b", "yy").state.register).toEqual({ text: "b", linewise: true });
    expect(run("a\n|b", "Y").state.register).toEqual({ text: "b", linewise: true });
    expect(run("a\n|b", "yk").view).toBe("|a\nb");
  });

  it("D and C act to the line end", () => {
    expect(view("ab|cd\nef", "D")).toBe("a|b\nef");
    expect(view("ab|cd\nef\ng", "2D")).toBe("a|b\ng");
    expect(view("ab|cd\nef", "CX")).toBe("abX|\nef");
  });

  it("x and X at line ends and with counts past the end", () => {
    expect(view("ab|c\nd", "x")).toBe("a|b\nd");
    expect(view("a|bc", "5x")).toBe("|a");
    expect(view("a\n|\nb", "x")).toBe("a\n|\nb");
    expect(view("ab|c", "X")).toBe("a|c");
    expect(view("ab|c", "5X")).toBe("|c");
    expect(view("a\n|bc", "X")).toBe("a\n|bc");
    expect(run("a|bc", "x").state.register).toEqual({ text: "b", linewise: false });
  });

  it("s and S change like cl and cc", () => {
    expect(view("a|bc", "sX")).toBe("aX|c");
    expect(view("a|bc", "SX")).toBe("X|");
  });

  it("r replaces characters with a count", () => {
    expect(view("a|bcd", "rx")).toBe("a|xcd");
    expect(view("a|bcd", "3rx")).toBe("axx|x");
    expect(view("a|bc", "5rx")).toBe("a|bc");
    expect(view("|", "rx")).toBe("|");
    expect(view("a|bc", "r5")).toBe("a|5c");
  });

  it("iw and aw on words, whitespace and punctuation", () => {
    expect(view("foo b|ar baz", "diw")).toBe("foo | baz");
    expect(view("foo b|ar baz", "daw")).toBe("foo |baz");
    expect(view("foo b|ar", "daw")).toBe("fo|o");
    expect(view("foo |  bar", "diw")).toBe("foo|bar");
    expect(view("foo |  bar", "daw")).toBe("fo|o");
    expect(view("foo.|.bar", "diw")).toBe("foo|bar");
    expect(view("|a b c", "d3iw")).toBe("| c");
    expect(view("|a b c", "d2aw")).toBe("|c");
    expect(view("a\n|\nb", "diw")).toBe("a\n|\nb");
  });

  it("every operator is safe on an empty document", () => {
    for (const keys of [
      "dd",
      "dw",
      "x",
      "X",
      "D",
      "C",
      "cc",
      "yy",
      "p",
      "P",
      "diw",
      "rx",
      "J",
      "dj",
      "G",
    ]) {
      const result = run("|", keys);
      expect(result.text, keys).toBe("");
      expect(result.head, keys).toBe(0);
    }
  });
});

describe("composer vim: put", () => {
  it("p and P put charwise text after and before the caret", () => {
    expect(view("foo b|ar", "yiwP")).toBe("foo ba|rbar");
    expect(view("a|b", "xp")).toBe("a|b");
    expect(view("|ab", "xp")).toBe("b|a");
    expect(view("|ab", "x3p")).toBe("baa|a");
    expect(view("|ab", "xP")).toBe("|ab");
  });

  it("p and P put linewise text on new lines", () => {
    expect(view("|a\nb", "ddp")).toBe("b\n|a");
    expect(view("a\n|b", "ddp")).toBe("a\n|b");
    expect(view("a\n|  b", "yyP")).toBe("a\n  |b\n  b");
    expect(view("|a\nb", "yy2p")).toBe("a\n|a\na\nb");
  });

  it("puts into an empty document", () => {
    expect(view("|", "p", { register: { text: "x", linewise: false } })).toBe("|x");
    expect(view("|", "p", { register: { text: "x", linewise: true } })).toBe("\n|x");
    expect(view("|", "P", { register: { text: "x", linewise: true } })).toBe("|x\n");
  });
});

describe("composer vim: entering insert", () => {
  it("i a I A place the caret as Vim does", () => {
    expect(run("a|bc", "i").view).toBe("a|bc");
    expect(run("a|bc", "i").state.mode).toBe("insert");
    expect(view("a|bc", "a")).toBe("ab|c");
    expect(view("ab|c", "a")).toBe("abc|");
    expect(view("a\n|\nb", "a")).toBe("a\n|\nb");
    expect(view("  ab|c", "I")).toBe("  |abc");
    expect(view("a|bc\nd", "A")).toBe("abc|\nd");
  });

  it("o and O open lines", () => {
    expect(view("a|b\nc", "oX")).toBe("ab\nX|\nc");
    expect(view("a\nc|d", "OX")).toBe("a\nX|\ncd");
    expect(view("|", "oX")).toBe("\nX|");
  });
});

describe("composer vim: history", () => {
  it("u and Ctrl-r ask the editor for history steps with counts", () => {
    expect(run("a|b", "u").last.history).toEqual({ kind: "undo", count: 1 });
    expect(run("a|b", "3u").last.history).toEqual({ kind: "undo", count: 3 });
    expect(run("a|b", "<C-r>").last.history).toEqual({ kind: "redo", count: 1 });
    const redo = run("a|b", "2<C-r>");
    expect(redo.last.history).toEqual({ kind: "redo", count: 2 });
    expect(redo.last.handled).toBe(true);
    expect(redo.state.pending).toBe("");
  });

  it("Ctrl-r is not Vim's in visual mode", () => {
    expect(run("a|b", "v<C-r>").last.handled).toBe(false);
  });
});

describe("composer vim: visual mode", () => {
  it("v selects with motions and d deletes inclusively", () => {
    const selected = run("foo |bar baz", "ve");
    expect(selected.state.mode).toBe("visual");
    expect(selected.last.selection).toEqual({ anchor: 4, head: 6 });
    const deleted = run("foo |bar baz", "ved");
    expect(deleted.view).toBe("foo | baz");
    expect(deleted.state.mode).toBe("normal");
    expect(deleted.state.register).toEqual({ text: "bar", linewise: false });
    expect(view("foo |bar baz", "vex")).toBe("foo | baz");
    expect(view("foo ba|r baz", "vbd")).toBe("foo | baz");
  });

  it("y yanks the selection and returns to its start", () => {
    const yanked = run("foo ba|r baz", "vby");
    expect(yanked.view).toBe("foo |bar baz");
    expect(yanked.state.register).toEqual({ text: "bar", linewise: false });
    expect(yanked.state.mode).toBe("normal");
  });

  it("c changes the selection", () => {
    expect(run("foo |bar baz", "veX").state.mode).toBe("visual");
    expect(view("foo |bar baz", "vecX")).toBe("foo X| baz");
  });

  it("p replaces the selection and takes it into the register", () => {
    const put = run("foo |bar baz", "yiwwviwp");
    expect(put.text).toBe("foo bar bar");
    expect(put.state.register).toEqual({ text: "baz", linewise: false });
  });

  it("o swaps ends and Escape leaves at the head", () => {
    const swapped = run("foo |bar baz", "veo");
    expect(swapped.last.selection).toEqual({ anchor: 6, head: 4 });
    expect(view("foo |bar baz", "veo<Esc>")).toBe("foo |bar baz");
    const escaped = run("foo |bar baz", "ve<Esc>");
    expect(escaped.view).toBe("foo ba|r baz");
    expect(escaped.state.mode).toBe("normal");
    expect(escaped.state.visualAnchor).toBeNull();
  });

  it("v and V toggle or switch", () => {
    expect(run("a|b", "vv").state.mode).toBe("normal");
    expect(run("a|b", "vV").state.mode).toBe("visual-line");
    expect(run("a|b", "VV").state.mode).toBe("normal");
    expect(run("a|b", "Vv").state.mode).toBe("visual");
  });

  it("V works on whole lines", () => {
    const deleted = run("a\nb|b\nc\nd", "Vjd");
    expect(deleted.view).toBe("a\n|d");
    expect(deleted.state.register).toEqual({ text: "bb\nc", linewise: true });
    expect(run("a\nb|b\nc", "Vy").state.register).toEqual({ text: "bb", linewise: true });
    expect(view("a\nb|b\nc", "VcX")).toBe("a\nX|\nc");
    expect(view("a\n|b\nc", "yyjVp")).toBe("a\nb\n|b");
  });

  it("selects text objects", () => {
    expect(run("foo b|ar baz", "viw").last.selection).toEqual({ anchor: 4, head: 6 });
  });
});
