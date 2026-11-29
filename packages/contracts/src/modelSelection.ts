import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { Predicate } from "effect";

const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});

const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  options: Schema.optional(Schema.Unknown),
});

export const ModelSelection = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionWire,
    SchemaTransformation.transformEffect({
      decode: (raw) => {
        const instanceIdSource =
          raw.instanceId !== undefined
            ? raw.instanceId
            : Predicate.isString(raw.provider)
              ? raw.provider
              : undefined;

        const normalized =
          raw.options !== undefined && raw.options !== null
            ? { instanceId: instanceIdSource, model: raw.model, options: raw.options }
            : { instanceId: instanceIdSource, model: raw.model };

        // SAFETY: ModelSelectionWire decodes and validates the normalized fields immediately after.
        return Effect.succeed(normalized as typeof ModelSelectionWire.Encoded);
      },
      encode: (value) =>
        Effect.succeed(
          value.options !== undefined
            ? { instanceId: value.instanceId, model: value.model, options: value.options }
            : { instanceId: value.instanceId, model: value.model },
        ),
    }),
  ),
);

export type ModelSelection = typeof ModelSelection.Type;
