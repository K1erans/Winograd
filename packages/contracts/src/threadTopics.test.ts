import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { StoredThreadTopic } from "./threadTopics.ts";

describe("StoredThreadTopic", () => {
  const decode = Schema.decodeUnknownSync(StoredThreadTopic);

  it("reads a topic this build understands", () => {
    const topic = { id: "topic-1", name: "Auth rework", summary: "Passkeys" };

    expect(decode(topic)).toEqual(topic);
  });

  it("reads a topic it cannot understand as none instead of failing", () => {
    expect(decode({ id: "topic-1", name: "", summary: 1 })).toBeNull();
    expect(decode("not a topic")).toBeNull();
  });
});
