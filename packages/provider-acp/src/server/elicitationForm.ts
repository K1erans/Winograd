import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";
import { Predicate } from "effect";

import { unknownRecord } from "./clientPolicy.ts";

type Field =
  | { readonly kind: "text"; readonly allowsEmpty: boolean }
  | { readonly kind: "number"; readonly integer: boolean }
  | { readonly kind: "boolean" }
  | { readonly kind: "choice"; readonly values: ReadonlySet<string> }
  | {
      readonly kind: "multiChoice";
      readonly values: ReadonlySet<string>;
      readonly minItems: number;
      readonly maxItems: number;
    };

type Option = OrchestrationV2UserInputQuestion["options"][number];

/** The JSON Schema keywords a form field is read from; each is checked before use. */
interface SchemaProperty {
  readonly type?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly enum?: unknown;
  readonly oneOf?: unknown;
  readonly items?: unknown;
  readonly minItems?: unknown;
  readonly maxItems?: unknown;
  readonly minLength?: unknown;
}

/** A form as the user answers it, and the elicitation response their answers make. */
export interface ElicitationQuestionForm {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly respond: (
    answers: ProviderUserInputAnswers,
  ) => EffectAcpSchema.CreateElicitationResponse;
}

export interface ElicitationForm {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  /**
   * Types answers as the schema declares them. Unknown keys and options are
   * dropped, as is an answer that does not fit its field. Returns undefined
   * when a required field is left without a valid answer.
   */
  readonly content: (
    answers: ProviderUserInputAnswers,
  ) => Record<string, EffectAcpSchema.ElicitationContentValue> | undefined;
}

function text<T>(value: T): string | undefined {
  return Predicate.isString(value) && value.trim().length > 0 ? value.trim() : undefined;
}

/** All of `entries` as options, or undefined when any entry cannot be one. */
function choiceOptions<T>(
  entries: T,
  toOption: <E>(entry: E) => Option | undefined,
): Option[] | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const options = entries.map(toOption);

  return options.every((option) => option !== undefined) ? distinctLabels(options) : undefined;
}

function hasDistinctLabels(options: ReadonlyArray<Option>): boolean {
  return new Set(options.map((option) => option.label)).size === options.length;
}

function quotedLabel(option: Option): Option {
  const label = JSON.stringify(option.value);
  const description = option.description === option.label ? label : option.description;

  return { ...option, label, description };
}

/** Colliding labels show their quoted values; quote every value if those still collide. */
function distinctLabels(options: Option[]): Option[] {
  if (hasDistinctLabels(options)) return options;
  const counts = new Map<string, number>();

  for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1);

  const relabeled = options.map((option) =>
    counts.get(option.label) === 1 ? option : quotedLabel(option),
  );

  return hasDistinctLabels(relabeled) ? relabeled : options.map(quotedLabel);
}

function enumOptions<T>(entries: T): Option[] | undefined {
  if (!Array.isArray(entries) || entries.length === 0 || !entries.every(Predicate.isString))
    return undefined;
  const counts = new Map<string, number>();

  for (const value of entries) counts.set(value.trim(), (counts.get(value.trim()) ?? 0) + 1);

  const options = entries.map((value) => {
    const plain = value.trim();
    const label = plain !== "" && counts.get(plain) === 1 ? plain : JSON.stringify(value);

    return { label, description: label, value };
  });

  // A quoted fallback can collide with a literal label; quote every value in that case.
  return new Set(options.map((option) => option.label)).size === options.length
    ? options
    : options.map((option) => {
        const label = JSON.stringify(option.value);

        return { ...option, label, description: label };
      });
}

/** Titled entries (`oneOf` on strings, `anyOf` on array items) carry a title for their `const`. */
function titledOption<E>(entry: E): Option | undefined {
  const option = unknownRecord(entry);

  if (!Predicate.isString(option?.const)) return undefined;

  const label = text(option.title) ?? text(option.const) ?? JSON.stringify(option.const);

  return { label, description: text(option.description) ?? label, value: option.const };
}

function parseField(
  property: SchemaProperty,
): { readonly field: Field; readonly options: Option[] } | undefined {
  switch (property.type) {
    case "string": {
      // ACP treats a null `enum` or `oneOf` like an omitted one.
      if ((property.enum ?? property.oneOf ?? undefined) === undefined) {
        const allowsEmpty = !(Predicate.isNumber(property.minLength) && property.minLength > 0);

        return { field: { kind: "text", allowsEmpty }, options: [] };
      }

      const options = Array.isArray(property.oneOf)
        ? choiceOptions(property.oneOf, titledOption)
        : enumOptions(property.enum);

      return options === undefined
        ? undefined
        : {
            field: { kind: "choice", values: new Set(options.map(optionValue)) },
            options,
          };
    }

    case "array": {
      // String items list plain values in `enum`; titled items list `{ const, title }` in `anyOf`.
      const items = unknownRecord(property.items);

      const options =
        items?.type === "string"
          ? enumOptions(items.enum)
          : items !== undefined && items.type === undefined
            ? choiceOptions(items.anyOf, titledOption)
            : undefined;

      if (options === undefined) return undefined;
      // The schema decode already limits counts to non-negative integers.
      const values = new Set(options.map(optionValue));
      const minItems = Predicate.isNumber(property.minItems) ? property.minItems : 0;
      const maxItems = Predicate.isNumber(property.maxItems) ? property.maxItems : Infinity;

      // Empty-only questions carry no choice worth asking.
      if (maxItems === 0 || minItems > maxItems || minItems > values.size) return undefined;

      return { field: { kind: "multiChoice", values, minItems, maxItems }, options };
    }

    case "boolean":
      return {
        field: { kind: "boolean" },
        options: [
          { label: "true", description: "Yes", value: "true" },
          { label: "false", description: "No", value: "false" },
        ],
      };
    case "number":
    case "integer":
      return { field: { kind: "number", integer: property.type === "integer" }, options: [] };
    default:
      return undefined;
  }
}

function optionValue(option: Option): string {
  return option.value ?? option.label;
}

function typedAnswer<A>(
  field: Field,
  answer: A,
): EffectAcpSchema.ElicitationContentValue | undefined {
  switch (field.kind) {
    case "text":
      // The client answers a skipped optional text question with "".
      return Predicate.isString(answer) && (answer !== "" || field.allowsEmpty)
        ? answer
        : undefined;
    case "boolean":
      if (Predicate.isBoolean(answer)) return answer;

      if (answer === "true") return true;

      return answer === "false" ? false : undefined;
    case "number": {
      const parsed = Predicate.isNumber(answer)
        ? answer
        : Predicate.isString(answer) && answer.trim().length > 0
          ? Number(answer.trim())
          : Number.NaN;

      if (!Number.isFinite(parsed)) return undefined;

      return field.integer && !Number.isInteger(parsed) ? undefined : parsed;
    }

    case "choice":
      return Predicate.isString(answer) && field.values.has(answer) ? answer : undefined;
    case "multiChoice": {
      if (!Array.isArray(answer)) return undefined;

      const selected = [
        ...new Set(
          answer.filter(
            (entry): entry is string => Predicate.isString(entry) && field.values.has(entry),
          ),
        ),
      ];

      // `[]` is an explicit empty selection, but a selection of only unknown
      // options is not one.
      if (selected.length === 0 && answer.length > 0) return undefined;

      return selected.length >= field.minItems && selected.length <= field.maxItems
        ? selected
        : undefined;
    }
  }
}

function requiredIds(schema: { readonly required?: unknown } | undefined): ReadonlySet<string> {
  return new Set(Array.isArray(schema?.required) ? schema.required.filter(Predicate.isString) : []);
}

/**
 * Applies the schema's `required` list to a form mapped outside `parseElicitationForm`: a single
 * choice the schema leaves optional can be skipped, and one it requires must be answered.
 */
export function withOptionalChoices<S>(
  form: ElicitationQuestionForm,
  requestedSchema: S,
): ElicitationQuestionForm {
  const schema = unknownRecord(requestedSchema);
  const properties = unknownRecord(schema?.properties) ?? {};
  const required = requiredIds(schema);

  return {
    questions: form.questions.map((question) =>
      question.required === undefined &&
      question.multiSelect !== true &&
      question.options.length > 0 &&
      Object.hasOwn(properties, question.id) &&
      !required.has(question.id)
        ? { ...question, required: false }
        : question,
    ),
    respond: (answers) =>
      form.questions.some(
        (question) => required.has(question.id) && !Object.hasOwn(answers, question.id),
      )
        ? { action: "cancel" }
        : form.respond(answers),
  };
}

// Decline unaskable forms; validate types and selection counts, leaving other constraints to the agent.
// `allowOther` lets single choices take typed text, sent as the field's value.
export function parseElicitationForm<S>(
  requestedSchema: S,
  message: string,
  { allowOther = false }: { readonly allowOther?: boolean } = {},
): ElicitationForm | undefined {
  const schema = unknownRecord(requestedSchema);
  const required = requiredIds(schema);
  const fields = new Map<string, Field>();

  const parsedFields: Array<{
    readonly id: string;
    readonly property: SchemaProperty;
    readonly options: Option[];
  }> = [];

  for (const [id, value] of Object.entries(unknownRecord(schema?.properties) ?? {})) {
    const property = unknownRecord(value);
    const parsed = property === undefined ? undefined : parseField(property);

    // Question ids must survive the contract's trim to round-trip answers.
    if (property === undefined || parsed === undefined || text(id) !== id) return undefined;
    fields.set(id, parsed.field);
    parsedFields.push({ id, property, options: parsed.options });
  }

  // An optional `<id>__other` or `<id>_other` text field is the free-text answer to optional
  // single choice `<id>`: ask them as one question and send custom text to the companion.
  // Multi-select keeps both fields, since it can answer with options and text.
  const companions = new Map<string, string>();

  for (const [id, field] of fields) {
    if (field.kind !== "choice" || required.has(id)) continue;

    const companionId = [`${id}__other`, `${id}_other`].find(
      (candidate) => fields.get(candidate)?.kind === "text" && !required.has(candidate),
    );

    if (companionId !== undefined) {
      companions.set(id, companionId);
    }
  }

  const folded = new Set(companions.values());
  const questions: OrchestrationV2UserInputQuestion[] = [];

  for (const { id, property, options } of parsedFields) {
    if (folded.has(id)) continue;
    const field = fields.get(id);
    const kind = field?.kind;

    let entry: OrchestrationV2UserInputQuestion = {
      id,
      header: text(property.title) ?? `Question ${questions.length + 1}`,
      question: text(property.description) ?? message,
      options,
    };

    if (
      !(
        kind === "text" ||
        kind === "number" ||
        companions.has(id) ||
        (allowOther && kind === "choice")
      )
    ) {
      entry = { ...entry, allowCustomAnswer: false };
    }

    if (kind === "multiChoice") entry = { ...entry, multiSelect: true };

    if (field?.kind === "multiChoice" && field.minItems > 1) {
      entry = { ...entry, minSelections: field.minItems };
    }

    // An empty selection answers "none" unless the schema demands a choice.
    if (field?.kind === "multiChoice" && field.minItems > 0 && required.has(id)) {
      entry = { ...entry, required: true };
    }

    if (kind !== "multiChoice" && !required.has(id)) entry = { ...entry, required: false };
    questions.push(entry);
  }

  return {
    questions,
    content: (answers) => {
      const entries: Array<[string, EffectAcpSchema.ElicitationContentValue]> = [];

      for (const [id, field] of fields) {
        if (folded.has(id)) continue;
        const answer = Object.hasOwn(answers, id) ? answers[id] : undefined;
        const typed = answer === undefined ? undefined : typedAnswer(field, answer);
        const companionId = companions.get(id);
        const companion = companionId === undefined ? undefined : fields.get(companionId);

        if (typed !== undefined) entries.push([id, typed]);
        else if (
          allowOther &&
          field.kind === "choice" &&
          Predicate.isString(answer) &&
          answer.trim() !== ""
        ) {
          entries.push([id, answer]);
        } else if (companionId !== undefined && companion !== undefined) {
          const companionAnswer = typedAnswer(companion, answer);

          if (companionAnswer !== undefined) entries.push([companionId, companionAnswer]);
        } else if (required.has(id)) return undefined;
      }

      // Own properties for every field, `__proto__` included; assigning to
      // `{}` would hit its inherited setter instead.
      return Object.fromEntries(entries);
    },
  };
}
