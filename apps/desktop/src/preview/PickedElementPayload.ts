import type { PickedElementPayload, PreviewAnnotationPayload } from "@t3tools/contracts";
import { Predicate } from "effect";

function isStringOrNull(value: unknown): value is string | null {
  return value === null || Predicate.isString(value);
}

function isFiniteNumberOrNull(value: unknown): value is number | null {
  return value === null || (Predicate.isNumber(value) && Number.isFinite(value));
}

type PickedStackFrame = PickedElementPayload["stack"][number];

type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

function isPickedStackFrame(frame: unknown): frame is PickedStackFrame {
  if (!Predicate.isObject(frame)) return false;

  return (
    isStringOrNull(frame["functionName"]) &&
    isStringOrNull(frame["fileName"]) &&
    isFiniteNumberOrNull(frame["lineNumber"]) &&
    isFiniteNumberOrNull(frame["columnNumber"])
  );
}

export function isPickedElementPayload(c: unknown): c is PickedElementPayload {
  if (!Predicate.isObject(c)) return false;

  if (!Predicate.isString(c["pageUrl"])) return false;

  if (!Predicate.isString(c["tagName"])) return false;

  if (!Predicate.isString(c["htmlPreview"])) return false;

  if (!Predicate.isString(c["styles"])) return false;

  if (!Predicate.isString(c["pickedAt"])) return false;

  if (!isStringOrNull(c["pageTitle"])) return false;

  if (!isStringOrNull(c["selector"])) return false;

  if (!isStringOrNull(c["componentName"])) return false;

  if (c["source"] !== null && !isPickedStackFrame(c["source"])) return false;

  if (!Array.isArray(c["stack"])) return false;

  if (!c["stack"].every(isPickedStackFrame)) return false;

  return true;
}

function isRect(rect: unknown): rect is Rect {
  if (!Predicate.isObject(rect)) return false;

  return ["x", "y", "width", "height"].every(
    (key) => Predicate.isNumber(rect[key]) && Number.isFinite(rect[key]),
  );
}

function isPoint(point: unknown): point is { readonly x: number; readonly y: number } {
  if (!Predicate.isObject(point)) return false;

  return (
    Predicate.isNumber(point["x"]) &&
    Number.isFinite(point["x"]) &&
    Predicate.isNumber(point["y"]) &&
    Number.isFinite(point["y"])
  );
}

export function isPreviewAnnotationPayload(
  annotation: unknown,
): annotation is PreviewAnnotationPayload {
  if (!Predicate.isObject(annotation)) return false;

  if (!Predicate.isString(annotation["id"])) return false;

  if (!Predicate.isString(annotation["pageUrl"])) return false;

  if (!isStringOrNull(annotation["pageTitle"])) return false;

  if (!Predicate.isString(annotation["comment"])) return false;

  if (!Predicate.isString(annotation["createdAt"])) return false;

  if (annotation["screenshot"] !== null) return false;

  const elements = annotation["elements"];

  if (!Array.isArray(elements)) return false;

  if (
    !elements.every((target) => {
      if (!Predicate.isObject(target)) return false;

      return (
        Predicate.isString(target["id"]) &&
        isPickedElementPayload(target["element"]) &&
        isRect(target["rect"])
      );
    })
  ) {
    return false;
  }

  const regions = annotation["regions"];

  if (!Array.isArray(regions)) return false;

  if (
    !regions.every((target) => {
      if (!Predicate.isObject(target)) return false;

      return Predicate.isString(target["id"]) && isRect(target["rect"]);
    })
  ) {
    return false;
  }

  const strokes = annotation["strokes"];

  if (!Array.isArray(strokes)) return false;

  if (
    !strokes.every((target) => {
      if (!Predicate.isObject(target)) return false;

      return (
        Predicate.isString(target["id"]) &&
        Predicate.isString(target["color"]) &&
        Predicate.isNumber(target["width"]) &&
        Number.isFinite(target["width"]) &&
        Array.isArray(target["points"]) &&
        target["points"].every(isPoint) &&
        isRect(target["bounds"])
      );
    })
  ) {
    return false;
  }

  const styleChanges = annotation["styleChanges"];

  if (!Array.isArray(styleChanges)) return false;

  if (
    !styleChanges.every((change) => {
      if (!Predicate.isObject(change)) return false;

      return (
        Predicate.isString(change["targetId"]) &&
        isStringOrNull(change["selector"]) &&
        Predicate.isString(change["property"]) &&
        Predicate.isString(change["previousValue"]) &&
        Predicate.isString(change["value"])
      );
    })
  ) {
    return false;
  }

  return true;
}
