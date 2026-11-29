import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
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

it("preview_open accepts a target while preserving open input constraints", () => {
  const decode = Schema.decodeUnknownSync(PreviewToolkit.tools.preview_open.parametersSchema);
  const target = { kind: "environment-port", port: 3000 };
  expect(decode({ target })).toEqual({ target });
  expect(decode({})).toEqual({});
  expect(decode({ url: "https://example.com" })).toEqual({ url: "https://example.com" });
  expect(decode({ url: "http://localhost:3000", target })).toEqual({
    url: "http://localhost:3000",
    target,
  });
  expect(() => decode({ target: { ...target, port: 0 } })).toThrow();
  expect(() => decode({ target, tabId: "tab-1", reuseExistingTab: false })).toThrow();
});
