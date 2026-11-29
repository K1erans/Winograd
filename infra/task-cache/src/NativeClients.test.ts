import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as NativeClients from "./NativeClients.ts";
import {
  createTestCloudflareR2ObjectBody,
  createTestR2Bucket,
  createTestR2MultipartUpload,
  createTestR2Object,
} from "./testBindings.ts";

const decodeUploadCreated = Schema.decodeUnknownSync(Schema.Struct({ uploadId: Schema.String }));
const decodePartUploaded = Schema.decodeUnknownSync(Schema.Struct({ etag: Schema.String }));

const tokenDigest = "210eb3d2c67a7207923e1999751300a87a2dd22839b258b80c3d805a6fe64984";

const auth = (name: string) => ({
  authorization: `Basic ${btoa(`${name}:fixture-token-012345678901234567890123456789`)}`,
});

const key = `ios/development/${"a".repeat(40)}`;
const base = `https://cache.example${NativeClients.routePrefix}${key}`;

function memoryBucket() {
  const objects = new Map<string, { bytes: ArrayBuffer; customMetadata: Record<string, string> }>();

  const uploads = new Map<
    string,
    { key: string; customMetadata: Record<string, string>; parts: Map<number, ArrayBuffer> }
  >();

  const resume = (objectKey: string, uploadId: string) =>
    createTestR2MultipartUpload({
      key: objectKey,
      uploadId,
      uploadPart: async (partNumber, body) => {
        uploads.get(uploadId)!.parts.set(partNumber, await new Response(body).arrayBuffer());

        return { partNumber, etag: `etag-${partNumber}` };
      },
      complete: async (parts) => {
        const upload = uploads.get(uploadId)!;
        const chunks = parts.map(({ partNumber }) => upload.parts.get(partNumber)!);
        const bytes = await new Blob(chunks).arrayBuffer();
        objects.set(objectKey, {
          bytes,
          customMetadata: upload.customMetadata,
        });
        uploads.delete(uploadId);

        return createTestR2Object({
          key: objectKey,
          size: bytes.byteLength,
          customMetadata: upload.customMetadata,
        });
      },
      abort: async () => void uploads.delete(uploadId),
    });

  const bucket = createTestR2Bucket({
    head: async (objectKey) =>
      objects.has(objectKey) ? createTestR2Object({ key: objectKey }) : null,
    get: async (objectKey) => {
      const object = objects.get(objectKey);

      return object
        ? createTestCloudflareR2ObjectBody({
            key: objectKey,
            size: object.bytes.byteLength,
            body: new Blob([object.bytes]).stream(),
            customMetadata: object.customMetadata,
          })
        : null;
    },
    createMultipartUpload: async (objectKey, options) => {
      const uploadId = `upload/${uploads.size}+`;
      uploads.set(uploadId, {
        key: objectKey,
        customMetadata: options?.customMetadata ?? {},
        parts: new Map(),
      });

      return resume(objectKey, uploadId);
    },
    resumeMultipartUpload: resume,
  });

  return { bucket, uploads };
}

const request = (path: string, init: RequestInit & { name: string }) =>
  Effect.gen(function* () {
    const native = yield* NativeClients.NativeClients;

    return yield* native.handle(
      new Request(`${base}${path}`, {
        ...init,
        headers: { ...auth(init.name), ...init.headers },
      }),
    );
  });

it.effect("serves a writer's multipart upload to readers with its digest", () => {
  const { bucket, uploads } = memoryBucket();

  const bindings: NativeClients.Bindings["Service"] = {
    CLIENTS: bucket,
    developerKeys: JSON.stringify({ julius: tokenDigest }),
    readerKeys: JSON.stringify({ "ci-reader": tokenDigest }),
    readLimit: { limit: async () => ({ success: true }) },
    storeLimit: { limit: async () => ({ success: true }) },
  };

  const digest = "d".repeat(64);

  return Effect.gen(function* () {
    const denied = yield* request("/uploads", {
      name: "ci-reader",
      method: "POST",
      headers: { "x-t3-digest": digest },
    });

    expect(denied.status).toBe(403);

    const created = yield* request("/uploads", {
      name: "julius",
      method: "POST",
      headers: { "x-t3-digest": digest, "x-t3-build-ms": "540000" },
    });

    const { uploadId } = decodeUploadCreated(yield* Effect.promise(() => created.json()));
    const parts = [];

    for (const [index, chunk] of ["native ", "client"].entries()) {
      const response = yield* request(`/uploads/${encodeURIComponent(uploadId)}/${index + 1}`, {
        name: "julius",
        method: "PUT",
        body: chunk,
        headers: { "content-length": String(chunk.length) },
      });

      const { etag } = decodePartUploaded(yield* Effect.promise(() => response.json()));
      parts.push({ partNumber: index + 1, etag });
    }

    const completed = yield* request(`/uploads/${encodeURIComponent(uploadId)}/complete`, {
      name: "julius",
      method: "POST",
      body: JSON.stringify({ parts }),
      headers: { "content-length": String(JSON.stringify({ parts }).length) },
    });

    expect(completed.status).toBe(204);

    const download = yield* request("", { name: "ci-reader", method: "GET" });
    expect(download.status).toBe(200);
    expect(download.headers.get("x-t3-digest")).toBe(digest);
    expect(download.headers.get("x-t3-build-ms")).toBe("540000");
    expect(download.headers.get("content-disposition")).toMatch(/filename="[a-f0-9]+\.tgz"$/);
    expect(yield* Effect.promise(() => download.text())).toBe("native client");

    const again = yield* request("/uploads", {
      name: "julius",
      method: "POST",
      headers: { "x-t3-digest": digest },
    });

    expect(yield* Effect.promise(() => again.json())).toEqual({ exists: true });
    expect(uploads.size).toBe(0);
  }).pipe(
    Effect.provide(
      NativeClients.layer.pipe(Layer.provide(Layer.succeed(NativeClients.Bindings, bindings))),
    ),
  );
});
