import * as NodeModule from "node:module";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

class CompileCacheFlushError extends Schema.TaggedError<CompileCacheFlushError>()(
  "CompileCacheFlushError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not flush the module compile cache.";
  }
}

// Windows force-kills on quit; persist the cache after startup.
export const flushCompileCache = Effect.try({
  try: () => {
    const preparedServerCache = Symbol.for("t3code.preparedServerCache");
    const host = globalThis;

    if (!(Predicate.hasProperty(host, preparedServerCache) && host[preparedServerCache])) {
      NodeModule.flushCompileCache();
    }
  },
  catch: (cause) => new CompileCacheFlushError({ cause }),
}).pipe(Effect.ignore);
