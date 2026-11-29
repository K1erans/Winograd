// @effect-diagnostics nodeBuiltinImport:off - test doubles bridge Node SQLite and Web Streams to Cloudflare Worker types.
import type * as NodeSqlite from "node:sqlite";
import type * as Cloudflare from "@cloudflare/workers-types";
import { Predicate } from "effect";
import * as DateTime from "effect/DateTime";
import type * as Schema from "effect/Schema";
import type * as Cache from "./Cache.ts";
import type { ProtocolBindings } from "./protocolTypes.ts";

type ProtocolR2ObjectBody = NonNullable<Awaited<ReturnType<ProtocolBindings["ARTIFACTS"]["get"]>>>;

const emptyD1Meta: Cloudflare.D1Response["meta"] = {
  duration: 0,
  size_after: 0,
  rows_read: 0,
  rows_written: 0,
  last_row_id: 0,
  changed_db: false,
  changes: 0,
};

function isCloudflareReadableStream(
  stream: ReadableStream<Uint8Array> | Cloudflare.ReadableStream<Uint8Array>,
): stream is Cloudflare.ReadableStream<Uint8Array> {
  return Predicate.isFunction(stream.getReader);
}

function toCloudflareReadableStream(
  stream: ReadableStream<Uint8Array>,
): Cloudflare.ReadableStream<Uint8Array> {
  if (isCloudflareReadableStream(stream)) {
    return stream;
  }

  throw new Error("Expected a Cloudflare-compatible ReadableStream in test double");
}

function toD1JsonValue(value: NodeSqlite.SQLOutputValue): Schema.Json {
  if (value instanceof Uint8Array) return Array.from(value);

  if (Predicate.isBigInt(value)) return Number(value);

  return value;
}

function createR2ObjectBase(options?: {
  readonly key?: string;
  readonly size?: number;
  readonly customMetadata?: Record<string, string>;
}): Cloudflare.R2Object {
  const uploaded = DateTime.toDateUtc(DateTime.makeUnsafe(0));

  if (options?.customMetadata !== undefined) {
    return {
      key: options.key ?? "test-object",
      version: "1",
      size: options.size ?? 0,
      etag: "etag",
      httpEtag: '"etag"',
      checksums: { toJSON: () => ({}) },
      uploaded,
      storageClass: "Standard",
      customMetadata: options.customMetadata,
      writeHttpMetadata: () => {},
    };
  }

  return {
    key: options?.key ?? "test-object",
    version: "1",
    size: options?.size ?? 0,
    etag: "etag",
    httpEtag: '"etag"',
    checksums: { toJSON: () => ({}) },
    uploaded,
    storageClass: "Standard",
    writeHttpMetadata: () => {},
  };
}

export function createTestR2Object(options?: {
  readonly key?: string;
  readonly size?: number;
  readonly customMetadata?: Record<string, string>;
}): Cloudflare.R2Object {
  return createR2ObjectBase(options);
}

export function createTestProtocolR2ObjectBody(options: {
  readonly key?: string;
  readonly size: number;
  readonly body: ReadableStream<Uint8Array>;
  readonly customMetadata?: Record<string, string>;
}): ProtocolR2ObjectBody {
  return {
    ...createR2ObjectBase(options),
    writeHttpMetadata: () => {},
    body: options.body,
    bodyUsed: false,
    arrayBuffer: () => new Response(options.body).arrayBuffer(),
    bytes: () => new Response(options.body).bytes(),
    text: () => new Response(options.body).text(),
    json: () => new Response(options.body).json(),
    blob: () => Promise.reject(new Error("Unused R2ObjectBody.blob in test")),
  };
}

export function createTestCloudflareR2ObjectBody(options: {
  readonly key?: string;
  readonly size: number;
  readonly body: ReadableStream<Uint8Array>;
  readonly customMetadata?: Record<string, string>;
}): Cloudflare.R2ObjectBody {
  const cfBody = toCloudflareReadableStream(options.body);

  return {
    ...createR2ObjectBase(options),
    writeHttpMetadata: () => {},
    body: cfBody,
    bodyUsed: false,
    arrayBuffer: () => new Response(options.body).arrayBuffer(),
    bytes: () => new Response(options.body).bytes(),
    text: () => new Response(options.body).text(),
    json: () => new Response(options.body).json(),
    blob: () => Promise.reject(new Error("Unused R2ObjectBody.blob in test")),
  };
}

export function createTestProtocolArtifacts(overrides?: {
  readonly get?: ProtocolBindings["ARTIFACTS"]["get"];
  readonly delete?: (keys: string | string[]) => Promise<void>;
}): ProtocolBindings["ARTIFACTS"] {
  const unused = (): never => {
    throw new Error("Unexpected R2 method call in test");
  };

  return {
    head: unused,
    get: overrides?.get ?? unused,
    put: unused,
    createMultipartUpload: unused,
    resumeMultipartUpload: unused,
    delete: overrides?.delete ?? unused,
    list: unused,
  };
}

export function createTestR2Bucket(overrides: {
  readonly head?: Cloudflare.R2Bucket["head"];
  readonly get?: (key: string) => Promise<Cloudflare.R2ObjectBody | null>;
  readonly createMultipartUpload?: Cloudflare.R2Bucket["createMultipartUpload"];
  readonly resumeMultipartUpload?: Cloudflare.R2Bucket["resumeMultipartUpload"];
}): Cloudflare.R2Bucket {
  const unused = (): never => {
    throw new Error("Unexpected R2Bucket method call in test");
  };

  return {
    head: overrides.head ?? unused,
    get: overrides.get ?? unused,
    put: unused,
    createMultipartUpload: overrides.createMultipartUpload ?? unused,
    resumeMultipartUpload: overrides.resumeMultipartUpload ?? unused,
    delete: unused,
    list: unused,
  };
}

export function createTestR2MultipartUpload(options: {
  readonly key: string;
  readonly uploadId: string;
  readonly uploadPart: (
    partNumber: number,
    body: ReadableStream<Uint8Array>,
  ) => Promise<Cloudflare.R2UploadedPart>;
  readonly complete: (
    parts: ReadonlyArray<Cloudflare.R2UploadedPart>,
  ) => Promise<Cloudflare.R2Object>;
  readonly abort: () => Promise<void>;
}): Cloudflare.R2MultipartUpload {
  return {
    key: options.key,
    uploadId: options.uploadId,
    uploadPart: (partNumber, value) => {
      if (!(value instanceof ReadableStream)) {
        throw new Error("Expected stream uploadPart body in test");
      }

      return options.uploadPart(partNumber, value);
    },
    complete: (parts) => options.complete(parts),
    abort: () => options.abort(),
  };
}

export function createSqliteD1Database(
  sqlite: NodeSqlite.DatabaseSync,
  hooks?: {
    readonly onQuery?: () => void;
    readonly onAll?: (
      sql: string,
      results: ReadonlyArray<Record<string, NodeSqlite.SQLOutputValue>>,
    ) => void;
    readonly onRun?: (sql: string, args: ReadonlyArray<NodeSqlite.SQLInputValue>) => void;
    readonly transactionalBatch?: boolean;
  },
): Cloudflare.D1Database {
  const runners = new WeakMap<Cloudflare.D1PreparedStatement, () => Promise<void>>();

  const unused = (): never => {
    throw new Error("Unexpected D1 method call in test");
  };

  const prepare = (sql: string): Cloudflare.D1PreparedStatement => {
    let args: NodeSqlite.SQLInputValue[] = [];

    const executeRun = () => {
      hooks?.onQuery?.();
      hooks?.onRun?.(sql, args);
      sqlite.prepare(sql).run(...args);
    };

    const statement: Cloudflare.D1PreparedStatement = {
      bind(...values) {
        args = values.map((value): NodeSqlite.SQLInputValue => {
          if (value === null || Predicate.isString(value) || Predicate.isNumber(value)) {
            return value;
          }

          if (Predicate.isBigInt(value)) {
            return value;
          }

          if (value instanceof ArrayBuffer) {
            return new Uint8Array(value);
          }

          if (ArrayBuffer.isView(value)) {
            return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
          }

          throw new Error("Unsupported SQLite bind parameter in test double");
        });

        return statement;
      },
      first: unused,
      raw: unused,
      all: async () => {
        hooks?.onQuery?.();
        const rawRows = sqlite.prepare(sql).all(...args);
        hooks?.onAll?.(sql, rawRows);

        const normalized = rawRows.map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([key, value]) => [key, toD1JsonValue(value)]),
          ),
        );

        return {
          success: true,
          meta: emptyD1Meta,
          results: JSON.parse(JSON.stringify(normalized)),
        };
      },
      run: async () => {
        executeRun();

        return {
          success: true,
          meta: emptyD1Meta,
          results: [],
        };
      },
    };

    runners.set(statement, async () => {
      executeRun();
    });

    return statement;
  };

  return {
    prepare,
    batch: async (statements) => {
      if (hooks?.transactionalBatch) {
        sqlite.exec("BEGIN");

        try {
          for (const statement of statements) {
            const runner = runners.get(statement);

            if (runner === undefined) {
              throw new Error("Unknown D1PreparedStatement in batch");
            }

            await runner();
          }

          sqlite.exec("COMMIT");
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      } else {
        await Promise.all(
          statements.map(async (statement) => {
            const runner = runners.get(statement);

            if (runner === undefined) {
              throw new Error("Unknown D1PreparedStatement in batch");
            }

            await runner();
          }),
        );
      }

      return [];
    },
    exec: unused,
    withSession: unused,
    dump: unused,
  };
}

export function createStubD1Database(): Cloudflare.D1Database {
  const unused = (): never => {
    throw new Error("Unexpected D1 method call in test");
  };

  return {
    prepare: unused,
    batch: unused,
    exec: unused,
    withSession: unused,
    dump: unused,
  };
}

export function createTestCacheBindings(
  overrides: Partial<Cache.Bindings["Service"]> = {},
): Cache.Bindings["Service"] {
  const allowAll: Cloudflare.RateLimit = {
    limit: async () => ({ success: true }),
  };

  return {
    INDEX: overrides.INDEX ?? createStubD1Database(),
    ARTIFACTS: overrides.ARTIFACTS ?? createTestProtocolArtifacts(),
    GC_BATCH_SIZE: overrides.GC_BATCH_SIZE ?? "256",
    developerKeys: overrides.developerKeys ?? "{}",
    readerKeys: overrides.readerKeys ?? "{}",
    readLimit: overrides.readLimit ?? allowAll,
    storeLimit: overrides.storeLimit ?? allowAll,
  };
}
