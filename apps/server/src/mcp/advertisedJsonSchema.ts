import * as Predicate from "effect/Predicate";
import { Tool } from "effect/ai";

type Json = null | boolean | number | string | Array<Json> | JsonObject;

interface JsonObject {
  [key: string]: Json;
}

const isJsonObject = (value: Json | undefined): value is JsonObject => Predicate.isObject(value);

const isNullSchema = (value: Json) =>
  isJsonObject(value) && value.type === "null" && Object.keys(value).length === 1;

const isBareAnyOf = (value: Json): value is { anyOf: Array<Json> } =>
  isJsonObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// A `Schema.fromJsonString` fallback. Advertised beside object shapes, it invites stringified input.
const isJsonStringSchema = (value: Json) =>
  isJsonObject(value) && value.type === "string" && value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS = new Map([
  ["maximum", Number.MAX_SAFE_INTEGER],
  ["minimum", Number.MIN_SAFE_INTEGER],
]);

// Gemini rejects function declarations whose enums hold anything but strings.
const isNonStringEnum = (key: string, value: Json) =>
  key === "enum" && Array.isArray(value) && value.some((item) => !Predicate.isString(item));

const tagOf = (branch: JsonObject, key: string): Json | undefined => {
  const property = isJsonObject(branch.properties) ? branch.properties[key] : undefined;

  return isJsonObject(property) && Array.isArray(property.enum) && property.enum.length === 1
    ? property.enum[0]
    : undefined;
};

/** One object for a tagged union of objects: each property once, the tag listing every value. */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;

  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject } =>
      isJsonObject(branch) && branch.type === "object" && isJsonObject(branch.properties),
  );

  if (objects.length !== branches.length) return undefined;

  const tag = Object.keys(objects[0]!.properties).find((key) => {
    const values = objects.map((object) => tagOf(object, key));

    return values.every((value) => value !== undefined) && new Set(values).size === values.length;
  });

  if (tag === undefined) return undefined;

  const properties: JsonObject = {
    [tag]: {
      type: "string",
      enum: objects.flatMap((object) => {
        const value = tagOf(object, tag);

        return value === undefined ? [] : [value];
      }),
    },
  };

  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];

      if (seen === undefined) properties[name] = property;
      else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = isJsonObject(seen) && isBareAnyOf(seen) ? seen.anyOf : [seen];

        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property)))
          properties[name] = { anyOf: [...options, property] };
      }
    }
  }

  const [first = [], ...others] = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );

  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );

  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

const isObjectMap = (branch: Json): branch is JsonObject =>
  Predicate.isObject(branch) &&
  branch.type === "object" &&
  (branch.properties === undefined ||
    (Predicate.isObject(branch.properties) && Object.keys(branch.properties).length === 0));

const isArrayOfObjects = (branch: Json) =>
  Predicate.isObject(branch) &&
  branch.type === "array" &&
  Predicate.isObject(branch.items) &&
  branch.items.type === "object";

/** Cursor's CallDynamicTool strips or corrupts a nested array-or-object union. Advertise the object map. */
const preferObjectMapOverItemArray = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length !== 2) return undefined;
  const objectMap = branches.find(isObjectMap);
  const itemArray = branches.find(isArrayOfObjects);

  return objectMap && itemArray ? objectMap : undefined;
};

const compact = (schema: Json, optional: boolean): Json => {
  if (Array.isArray(schema)) return schema.map((item) => compact(item, false));

  return isJsonObject(schema) ? compactObject(schema, optional) : schema;
};

const compactObject = (schema: JsonObject, optional: boolean): JsonObject => {
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  let result: JsonObject = {};

  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === true) continue;

    if (SAFE_INTEGER_BOUNDS.get(key) === value) continue;

    if (isNonStringEnum(key, value)) continue;
    result[key] =
      key === "properties" && isJsonObject(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, property]) => [
              name,
              compact(property, !required.has(name)),
            ]),
          )
        : compact(value, false);
  }

  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter((branch) => !(optional && isNullSchema(branch)) && !isJsonStringSchema(branch));

    const { anyOf: _anyOf, ...rest } = result;

    const only =
      branches.length === 1
        ? branches[0]
        : (mergeTaggedObjects(branches) ?? preferObjectMapOverItemArray(branches));

    result = isJsonObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
  }

  return result;
};

/**
 * The input schema T3 advertises for a tool. Drops JSON noise that every thread pays for:
 * `additionalProperties: true`, safe-integer bounds, nested `anyOf`, JSON-string fallbacks, and
 * the `null` branch of optional properties. A tagged union of objects becomes one object.
 * An array-or-object map union advertises only the object map. Decoding still uses the full schema.
 */
export const advertisedJsonSchema = (tool: Tool.Any): ReturnType<typeof Tool.getJsonSchema> => {
  // SAFETY: Tool.getJsonSchema emits a JSON Schema document, which holds only JSON values.
  const schema = Tool.getJsonSchema(tool) as JsonObject;

  return compactObject(schema, false);
};
