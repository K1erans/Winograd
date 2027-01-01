import { pressDesktopKey } from "@t3tools/client-runtime/test-desktop/keys";
import type { DesktopInput } from "@t3tools/contracts/testDesktop";
import { useGT } from "gt-react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Keyboard } from "lucide-react";
import { useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";

const modifierKeys = [
  ["Ctrl", "ControlLeft"],
  ["Alt", "AltLeft"],
  ["Super", "MetaLeft"],
  ["Shift", "ShiftLeft"],
] as const;

// Keys the hidden field would otherwise act on itself; a soft keyboard may report them only as input.
const fieldKeys = new Set([
  "Backspace",
  "Delete",
  "Enter",
  "Escape",
  "Tab",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
]);

// US keys for space and punctuation, by their plain and shifted characters.
const punctuationKeys = new Map(
  (
    [
      [" ", "Space"],
      ["-_", "Minus"],
      ["=+", "Equal"],
      ["[{", "BracketLeft"],
      ["]}", "BracketRight"],
      ["\\|", "Backslash"],
      [";:", "Semicolon"],
      ["'\"", "Quote"],
      [",<", "Comma"],
      [".>", "Period"],
      ["/?", "Slash"],
      ["`~", "Backquote"],
    ] as const
  ).flatMap(([chars, code]) => [...chars].map((char) => [char, code] as const)),
);

/** The physical key a sticky shortcut presses for a typed letter, digit or punctuation mark. */
function keyCode(text: string) {
  if (/^[a-z]$/i.test(text)) return "Key" + text.toUpperCase();

  if (/^[0-9]$/.test(text)) return "Digit" + text;

  return punctuationKeys.get(text) ?? null;
}

/** Opens the soft keyboard bar; flushes the render so the field takes focus inside the tap. */
export function DesktopKeyboardButton({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();

  return (
    <Button
      size="icon-xs"
      variant="ghost"
      aria-label={gt`Keyboard`}
      aria-pressed={open}
      onClick={() => flushSync(() => onOpenChange(!open))}
    >
      <Keyboard />
    </Button>
  );
}

/**
 * A bar under the desktop with a hidden field that opens the phone's keyboard, and a row of sticky
 * modifiers and keys a phone keyboard lacks. Text goes out as `text` input, so its limits apply.
 */
export function DesktopKeyboard({ input }: { input: (event: DesktopInput) => void }) {
  const gt = useGT();
  const [armed, setArmed] = useState<readonly string[]>([]);

  function press(code: string, modifiers: readonly string[] = armed) {
    pressDesktopKey(input, modifiers, code);
    setArmed([]);
  }

  function type(text: string) {
    const code = keyCode(text);

    if (armed.length && code) {
      press(code);

      return;
    }

    setArmed([]);
    input({ type: "text", text });
  }

  const beforeInput = useStableCallback((event: InputEvent) => {
    if (event.isComposing || event.inputType === "insertCompositionText") return;
    // The field stays empty: everything typed goes to the desktop instead.
    event.preventDefault();

    switch (event.inputType) {
      case "insertText":
      case "insertReplacementText":
      case "insertFromPaste": {
        // A text field carries the text in data; other editors in dataTransfer.
        const text = event.data ?? event.dataTransfer?.getData("text/plain");

        if (text) type(text);
        break;
      }

      case "deleteContentBackward":
        press("Backspace");
        break;
      case "deleteContentForward":
        press("Delete");
        break;
      case "deleteWordBackward":
        press("Backspace", ["ControlLeft"]);
        break;
      case "deleteWordForward":
        press("Delete", ["ControlLeft"]);
        break;
      case "insertLineBreak":
      case "insertParagraph":
        press("Enter");
    }
  });

  // React's onBeforeInput is a keypress polyfill without inputType.
  const field = useStableCallback((node: HTMLTextAreaElement | null) => {
    if (!node) return;
    node.addEventListener("beforeinput", beforeInput);

    return () => node.removeEventListener("beforeinput", beforeInput);
  });

  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-1 px-2"
      // Keep focus in the hidden field so the phone keyboard stays open while a key is tapped.
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
    >
      <textarea
        ref={field}
        rows={1}
        autoFocus
        aria-label={gt`Type on the desktop`}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        data-keybinding-capture
        className="sr-only text-base"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !fieldKeys.has(event.key)) return;
          event.preventDefault();
          press(event.key);
        }}
        onCompositionEnd={(event) => {
          const text = event.data;
          event.currentTarget.value = "";

          if (text) type(text);
        }}
      />
      {modifierKeys.map(([label, code]) => (
        <Button
          key={code}
          size="xs"
          variant={armed.includes(code) ? "default" : "outline"}
          aria-pressed={armed.includes(code)}
          onClick={() =>
            setArmed(armed.includes(code) ? armed.filter((key) => key !== code) : [...armed, code])
          }
        >
          {label}
        </Button>
      ))}
      {(
        [
          ["Esc", "Escape"],
          ["Tab", "Tab"],
        ] as const
      ).map(([label, code]) => (
        <Button key={code} size="xs" variant="outline" onClick={() => press(code)}>
          {label}
        </Button>
      ))}
      {(
        [
          [gt`Left arrow`, "ArrowLeft", ArrowLeft],
          [gt`Down arrow`, "ArrowDown", ArrowDown],
          [gt`Up arrow`, "ArrowUp", ArrowUp],
          [gt`Right arrow`, "ArrowRight", ArrowRight],
        ] as const
      ).map(([label, code, Icon]) => (
        <Button
          key={code}
          size="icon-xs"
          variant="outline"
          aria-label={label}
          onClick={() => press(code)}
        >
          <Icon />
        </Button>
      ))}
    </div>
  );
}
