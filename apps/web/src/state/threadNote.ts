import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";

export const threadNoteDialogAtom = Atom.make<ScopedThreadRef | null>(null).pipe(Atom.keepAlive);

export function openThreadNoteDialog(thread: ScopedThreadRef) {
  appAtomRegistry.set(threadNoteDialogAtom, thread);
}

/** Closes the dialog only while it still shows `thread`, so a late save spares a newer one. */
export function closeThreadNoteDialog(thread: ScopedThreadRef) {
  if (appAtomRegistry.get(threadNoteDialogAtom) === thread) {
    appAtomRegistry.set(threadNoteDialogAtom, null);
  }
}
