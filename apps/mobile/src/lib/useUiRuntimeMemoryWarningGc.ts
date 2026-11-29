import { AppState } from "react-native";
import { scheduleOnUI } from "react-native-worklets";
import { Predicate } from "effect";

function collectUiRuntimeGarbage() {
  "worklet";
  // SAFETY: `gc` is only read and type-checked as a function below before it is called.
  const gc = (globalThis as { gc?: () => void }).gc;

  if (Predicate.isFunction(gc)) gc();
}

/** iOS memory warnings collect only RN's heap; collect worklets too to release shadow nodes and serializables. */
export function installUiRuntimeMemoryWarningGc(): () => void {
  const subscription = AppState.addEventListener("memoryWarning", () => {
    scheduleOnUI(collectUiRuntimeGarbage);
  });

  return () => subscription.remove();
}
