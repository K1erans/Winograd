import type { ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

type ExpressionWrapper =
  | ESTree.ChainExpression
  | ESTree.ParenthesizedExpression
  | ESTree.TSNonNullExpression
  | ESTree.TSAsExpression
  | ESTree.TSTypeAssertion;

export type AstNode = ESTree.Node;

export type MaybeAstNode = AstNode | null | undefined;

const isAstNode = (value: unknown): value is AstNode =>
  Predicate.isObject(value) && "type" in value && Predicate.isString(value.type);

const isExpressionWrapper = (node: AstNode): node is ExpressionWrapper =>
  node.type === "ChainExpression" ||
  node.type === "ParenthesizedExpression" ||
  node.type === "TSNonNullExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "TSTypeAssertion";

export function unwrapExpression(node: MaybeAstNode): Option.Option<AstNode> {
  if (node == null) return Option.none();
  let current: AstNode = node;

  while (isExpressionWrapper(current)) {
    current = current.expression;
  }

  return Option.some(current);
}

export function getPropertyName(node: MaybeAstNode): Option.Option<string> {
  if (node == null) return Option.none();

  if (node.type === "Identifier" || node.type === "PrivateIdentifier") {
    return Option.some(node.name);
  }

  if (node.type === "Literal" && Predicate.isString(node.value)) {
    return Option.some(node.value);
  }

  return Option.none();
}

export function isIdentifier(node: Option.Option<AstNode>, name?: string): boolean {
  if (Option.isNone(node)) return false;
  const expression = node.value;

  return expression.type === "Identifier" && (name === undefined || expression.name === name);
}

export function getAstChildren(node: AstNode): ReadonlyArray<AstNode> {
  const children: Array<AstNode> = [];

  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;

    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAstNode(item)) children.push(item);
      }
    } else if (isAstNode(value)) {
      children.push(value);
    }
  }

  return children;
}
