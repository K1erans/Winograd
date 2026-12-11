import type { Editor } from "@tiptap/core";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";

import type { VimMode } from "~/composer-vim";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

function Composer({
  value,
  onCommandKeyDown,
  onVimModeChange,
}: {
  value: string;
  onCommandKeyDown: NonNullable<ComposerPromptEditorProps["onCommandKeyDown"]>;
  onVimModeChange: (mode: VimMode) => void;
}) {
  const [prompt, setPrompt] = useState({ value, cursor: value.length });

  return (
    <ComposerPromptEditor
      editorRef={{ current: null }}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled
      vimModeEnabled
      onVimModeChange={onVimModeChange}
      contextRecords={new Map()}
      skills={[]}
      disabled={false}
      placeholder=""
      onChange={(next, cursor) => setPrompt({ value: next, cursor })}
      onPaste={() => {}}
      onCommandKeyDown={onCommandKeyDown}
    />
  );
}

async function mountVimComposer(value: string) {
  const modes: VimMode[] = [];
  let menuOpen = false;

  const onCommandKeyDown = vi.fn((key: string) => {
    if (key !== "Escape" || !menuOpen) return false;
    menuOpen = false;

    return true;
  });

  const screen = await render(
    <Composer
      value={value}
      onCommandKeyDown={onCommandKeyDown}
      onVimModeChange={(mode) => modes.push(mode)}
    />,
  );

  const element = screen.container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");

  if (!element) throw new Error("Composer did not mount");
  const { editor } = element;
  // Tiptap's focus command defers the DOM focus; keyboard events need it now.
  await act(async () => {
    editor.commands.setTextSelection(editor.state.doc.content.size);
    editor.view.focus();
  });

  return Object.assign(screen, {
    editor,
    onCommandKeyDown,
    mode: () => modes.at(-1) ?? "insert",
    openMenu: () => {
      menuOpen = true;
    },
    text: () => editor.getText({ blockSeparator: "\n" }),
  });
}

it("edits a multi-line prompt with Vim keys and still sends with Enter", async () => {
  await using screen = await mountVimComposer("alpha beta\ngamma delta");

  await userEvent.keyboard("{Escape}");
  expect(screen.mode()).toBe("normal");

  await userEvent.keyboard("gg0dw");
  expect(screen.text()).toBe("beta\ngamma delta");

  await userEvent.keyboard("u");
  expect(screen.text()).toBe("alpha beta\ngamma delta");

  await userEvent.keyboard("{Control>}r{/Control}");
  expect(screen.text()).toBe("beta\ngamma delta");

  await userEvent.keyboard("cwzeta{Escape}");
  expect(screen.text()).toBe("zeta\ngamma delta");
  expect(screen.mode()).toBe("normal");

  await userEvent.keyboard("jddp");
  expect(screen.text()).toBe("zeta\ngamma delta");

  await userEvent.keyboard("ggddp");
  expect(screen.text()).toBe("gamma delta\nzeta");

  await userEvent.keyboard("A!{Escape}onext{Escape}");
  expect(screen.text()).toBe("gamma delta\nzeta!\nnext");

  await userEvent.keyboard("q");
  expect(screen.text()).toBe("gamma delta\nzeta!\nnext");

  screen.onCommandKeyDown.mockClear();
  await userEvent.keyboard("{Enter}");
  expect(screen.onCommandKeyDown).toHaveBeenCalledWith("Enter", expect.anything());
  expect(screen.text()).toBe("gamma delta\nzeta!\nnext");
});

it("closes an open menu with Esc before leaving Insert mode", async () => {
  await using screen = await mountVimComposer("hello");

  screen.openMenu();
  await userEvent.keyboard("{Escape}");
  expect(screen.mode()).toBe("insert");

  await userEvent.keyboard("{Escape}");
  expect(screen.mode()).toBe("normal");
});

it("blocks composed input in Normal mode and accepts it in Insert mode", async () => {
  await using screen = await mountVimComposer("hello");
  const { view } = screen.editor;

  const compose = async () => {
    await act(async () => {
      view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      view.dom.dispatchEvent(
        new CompositionEvent("compositionupdate", { bubbles: true, data: "あ" }),
      );
      const node = document.createTreeWalker(view.dom, NodeFilter.SHOW_TEXT).nextNode()!;
      node.textContent = "あ" + node.textContent;
    });
    await act(async () => {
      view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "あ" }));
    });
  };

  await userEvent.keyboard("{Escape}0");

  const accent = new InputEvent("beforeinput", {
    inputType: "insertText",
    data: "é",
    cancelable: true,
    bubbles: true,
  });

  view.dom.dispatchEvent(accent);
  expect(accent.defaultPrevented).toBe(true);
  await compose();
  expect(screen.text()).toBe("hello");
  expect(view.dom.textContent).toBe("hello");
  await userEvent.keyboard("i");
  await compose();
  await vi.waitFor(() => expect(screen.text()).toBe("あhello"));
});
