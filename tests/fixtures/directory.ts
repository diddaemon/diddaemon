import { type Operation, resource } from "effection";
import { joined } from "../../src/core/effects.ts";

/** The directory outlives every resource acquired after it in the same scope. */
export function* useTempDirectory(prefix: string): Operation<string> {
  return yield* resource(function* (provide) {
    // Disposable filesystem root owned until every dependent resource has closed.
    const directory = yield* joined(() => Deno.makeTempDir({ prefix }));
    try {
      yield* provide(yield* joined(() => Deno.realPath(directory)));
    } finally {
      yield* joined(() => Deno.remove(directory, { recursive: true }));
    }
  });
}
