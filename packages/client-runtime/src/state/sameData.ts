import * as Equal from "effect/Equal";
import * as Predicate from "effect/Predicate";

/**
 * Structural equality for decoded wire data: plain objects and arrays compare by content, values
 * like `DateTime` by their own `Equal`, and a missing field equals an undefined one.
 *
 * `Schema.toEquivalence` re-validates every union member against both sides, so comparing a
 * thread's rows on each live update cost hundreds of ms on a mid-range Android phone.
 */
export function sameData<Data>(left: Data, right: Data): boolean {
  if (left === right) return true;

  if (!Predicate.isObjectOrArray(left) || !Predicate.isObjectOrArray(right)) return false;

  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;

    for (let index = 0; index < left.length; index += 1) {
      if (!sameData(left[index], right[index])) return false;
    }

    return true;
  }

  if (!Predicate.isObject(left) || !Predicate.isObject(right)) return false;
  const prototype = Object.getPrototypeOf(left);

  if (prototype !== Object.prototype && prototype !== null) {
    return Equal.isEqual(left) && Equal.equals(left, right);
  }

  if (Object.getPrototypeOf(right) !== prototype) return false;

  for (const key in left) {
    if (!sameData(left[key], right[key])) return false;
  }

  for (const key in right) {
    if (right[key] !== undefined && !Object.hasOwn(left, key)) return false;
  }

  return true;
}
