import { Predicate } from "effect";

/** The hast fields these text readers use; any hast node, or a looser plugin node, fits. */
interface HastTextNode {
  readonly type?: string;
  readonly value?: string;
  readonly children?: ReadonlyArray<HastTextNode>;
}

export function plainHastText(node: HastTextNode | null | undefined): string | null {
  if (!node?.children) {
    return null;
  }

  const parts = node.children.map((child) => {
    if (child && child.type === "text" && Predicate.isString(child.value)) {
      return child.value;
    }

    return null;
  });

  return parts.every((part) => part !== null) ? parts.join("") : null;
}

export function hastPlainTextDeep(node: HastTextNode | null | undefined): string {
  if (!node) return "";

  if (node.type === "text" && Predicate.isString(node.value)) {
    return node.value;
  }

  if (!node.children) return "";

  return node.children.map(hastPlainTextDeep).join("");
}

export function hastHasText(node: HastTextNode | null | undefined): boolean {
  if (!node) return false;

  if (node.type === "text" && Predicate.isString(node.value) && node.value.trim().length > 0) {
    return true;
  }

  return node.children?.some(hastHasText) === true;
}
