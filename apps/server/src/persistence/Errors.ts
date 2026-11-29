import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

function summarizeSchemaIssue(issue: SchemaIssue.Issue): string {
  return Match.value(issue).pipe(
    Match.tag(
      "Filter",
      "Encoding",
      "Pointer",
      (nested) => `${nested._tag}(${summarizeSchemaIssue(nested.issue)})`,
    ),
    Match.tag(
      "Composite",
      "AnyOf",
      (group) => `${group._tag}(${group.issues.map(summarizeSchemaIssue).join(",")})`,
    ),
    Match.orElse((other) => other._tag),
  );
}

export const PersistenceErrorCorrelation = Schema.Union([
  Schema.Struct({ sessionId: Schema.String }),
  Schema.Struct({ currentSessionId: Schema.String }),
  Schema.Struct({ pairingLinkId: Schema.String }),
  Schema.Struct({ threadId: Schema.String }),
]);

export type PersistenceErrorCorrelation = typeof PersistenceErrorCorrelation.Type;

export class PersistenceSqlError extends Schema.TaggedError<PersistenceSqlError>()(
  "PersistenceSqlError",
  {
    operation: Schema.String,
    detail: Schema.optional(Schema.String),
    correlation: Schema.optional(PersistenceErrorCorrelation),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail === undefined
      ? `SQL error in ${this.operation}`
      : `SQL error in ${this.operation}: ${this.detail}`;
  }
}

export class PersistenceDecodeError extends Schema.TaggedError<PersistenceDecodeError>()(
  "PersistenceDecodeError",
  {
    operation: Schema.String,
    issue: Schema.String,
    correlation: Schema.optional(PersistenceErrorCorrelation),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  static fromSchemaError(
    operation: string,
    cause: Schema.SchemaError,
    correlation?: PersistenceErrorCorrelation,
  ): PersistenceDecodeError {
    return new PersistenceDecodeError(
      correlation === undefined
        ? { operation, issue: summarizeSchemaIssue(cause.issue), cause }
        : { operation, issue: summarizeSchemaIssue(cause.issue), correlation, cause },
    );
  }

  override get message(): string {
    return `Decode error in ${this.operation}: ${this.issue}`;
  }
}

function sqliteCondition(cause: unknown): string | undefined {
  let value = cause;

  for (let depth = 0; depth < 4 && Predicate.isObject(value); depth += 1) {
    if (
      "errcode" in value &&
      Predicate.isNumber(value.errcode) &&
      "errstr" in value &&
      Predicate.isString(value.errstr)
    ) {
      return `SQLITE(${value.errcode}) ${value.errstr}`;
    }

    value = "cause" in value ? value.cause : undefined;
  }

  return undefined;
}

// Keep rejected payloads out of diagnostics; report only schema issue tags or normalized driver conditions.
function describeSqlCause(cause: unknown): string | undefined {
  if (Schema.isSchemaError(cause)) return summarizeSchemaIssue(cause.issue);

  return sqliteCondition(cause);
}

export function toPersistenceSqlError(operation: string) {
  return (cause: unknown): PersistenceSqlError => {
    const detail = describeSqlCause(cause);

    return new PersistenceSqlError(
      detail === undefined ? { operation, cause } : { operation, detail, cause },
    );
  };
}

export function toPersistenceDecodeError(operation: string) {
  return (cause: Schema.SchemaError): PersistenceDecodeError =>
    PersistenceDecodeError.fromSchemaError(operation, cause);
}

export type OrchestrationEventStoreError = PersistenceSqlError | PersistenceDecodeError;

export type OrchestrationCommandReceiptRepositoryError =
  | PersistenceSqlError
  | PersistenceDecodeError;

export type ProviderSessionRuntimeRepositoryError = PersistenceSqlError | PersistenceDecodeError;

export type AuthPairingLinkRepositoryError = PersistenceSqlError | PersistenceDecodeError;

export type AuthSessionRepositoryError = PersistenceSqlError | PersistenceDecodeError;

export type PullRequestFilesViewedRepositoryError = PersistenceSqlError | PersistenceDecodeError;

export type IssueTrackerBindingsRepositoryError = PersistenceSqlError | PersistenceDecodeError;

export type PullRequestReviewGuideRepositoryError = PersistenceSqlError | PersistenceDecodeError;

export type ProjectionRepositoryError = PersistenceSqlError | PersistenceDecodeError;
