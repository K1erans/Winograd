import { expect, it } from "@effect/vitest";
import type * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { PreviewToolkit } from "./tools.ts";
import { Predicate } from "effect";

const schemaHasMultipleAllOfDescriptions = (schema: Schema.Json): boolean => {
  if (
    schema === null ||
    Predicate.isString(schema) ||
    Predicate.isNumber(schema) ||
    Predicate.isBoolean(schema)
  ) {
    return false;
  }

  const allOf =
    Predicate.hasProperty(schema, "allOf") && Array.isArray(schema.allOf) ? schema.allOf : [];

  const descriptionCount = allOf.filter(
    (member) =>
      Predicate.hasProperty(member, "description") && Predicate.isString(member.description),
  ).length;

  return descriptionCount > 1 || Object.values(schema).some(schemaHasMultipleAllOfDescriptions);
};

it("exports provider-compatible object schemas", () => {
  for (const tool of Object.values(PreviewToolkit.tools)) {
    // SAFETY: Tool.getJsonSchema emits a plain JSON Schema document (JSON values only) with an object root.
    const schema = Tool.getJsonSchema(tool) as Schema.JsonObject & {
      readonly properties?: Schema.JsonObject;
    };

    expect(schema.type, `${tool.name} must export a top-level object schema`).toBe("object");
    expect(schema.anyOf, `${tool.name} must not export a root anyOf`).toBeUndefined();
    expect(schema.oneOf, `${tool.name} must not export a root oneOf`).toBeUndefined();

    if (tool.name === "preview_navigate") {
      expect(schemaHasMultipleAllOfDescriptions(schema)).toBe(false);
    }

    expect(
      schema.properties?.tabId,
      `${tool.name} must allow an explicit collaborative browser tab target`,
    ).toBeDefined();
  }
});
