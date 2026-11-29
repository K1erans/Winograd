import { useState } from "react";

/** Keyed by thread so a send abandoned by a thread switch cannot pin the next thread's lift. */
export function useKeyboardSendLift(threadKey: string, keyboardVisible: boolean) {
  const [liftThreadKey, setLiftThreadKey] = useState<string | null>(null);

  if (liftThreadKey !== null && !keyboardVisible) setLiftThreadKey(null);

  return {
    sendingWithKeyboard: liftThreadKey === threadKey,
    start: (targetThreadKey: string) => setLiftThreadKey(targetThreadKey),
    abandon: (targetThreadKey: string) =>
      setLiftThreadKey((key) => (key === targetThreadKey ? null : key)),
  };
}
