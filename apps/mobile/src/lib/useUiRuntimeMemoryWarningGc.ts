import { AppState } from "react-native";
import { scheduleOnUI } from "react-native-worklets";
import { Predicate } from "effect";

function collectUiRuntimeGarbage() {
  "worklet";
  // SAFETY: `gc` is only read and type-checked as a function below before it is called.
  const gc = (globalThis as { gc?: () => void }).gc;

  if (Predicate.isFunction(gc)) gc();
}

/**
 * iOS memory warnings collect only RN's heap; collect worklets too to release shadow nodes and
 * serializables. Android sends JS no memory warning, and the idle worklet runtime allocates too
 * little to collect on its own, so leaving the app collects it as well.
 */
export function installUiRuntimeMemoryWarningGc(): () => void {
  const collect = () => scheduleOnUI(collectUiRuntimeGarbage);
  const warning = AppState.addEventListener("memoryWarning", collect);

  const leave = AppState.addEventListener("change", (state) => {
    if (state === "background") collect();
  });

  return () => {
    warning.remove();
    leave.remove();
  };
}
