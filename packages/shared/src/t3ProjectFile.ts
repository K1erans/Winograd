import * as Exit from "effect/Exit";
import type * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";

import { T3ProjectFile, T3_PROJECT_FILE_SCHEMA_URL } from "@t3tools/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const T3ProjectFileFromJson = fromLenientJson(T3ProjectFile);

const decodeT3ProjectFile = Schema.decodeExit(T3ProjectFileFromJson);

export function parseT3ProjectFile(contents: string): T3ProjectFile | null {
  const decoded = decodeT3ProjectFile(contents);

  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export type T3ProjectFileJsonSchema = JsonSchema.JsonSchema & {
  readonly $schema: "https://json-schema.org/draft/2020-12/schema";
  readonly $id: typeof T3_PROJECT_FILE_SCHEMA_URL;
  readonly $defs?: JsonSchema.Definitions;
};

export function buildT3ProjectFileJsonSchema(): T3ProjectFileJsonSchema {
  const document = Schema.toJsonSchemaDocument(T3ProjectFile, { onExcessProperty: "error" });

  if (document.definitions && Object.keys(document.definitions).length > 0) {
    return {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: T3_PROJECT_FILE_SCHEMA_URL,
      ...document.schema,
      $defs: document.definitions,
    };
  }

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: T3_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
}
