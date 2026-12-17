import { type Operation, resource } from "effection";
import { loadSecrets } from "../../src/runtime/secrets.ts";
import { joined } from "../../src/core/effects.ts";

/**
 * Initialize synthetic runtime secrets at a fixture-owned path. Acquire this after
 * the directory and before vaults/workers; reverse teardown wipes these buffers last.
 */
export function* useRuntimeSecrets(
  path: string,
): Operation<Awaited<ReturnType<typeof loadSecrets>>> {
  return yield* resource(function* (provide) {
    // Synthetic key material cleared by its resource owner after dependent stores close.
    const secrets = yield* joined(() => loadSecrets(path, true));
    try {
      yield* provide(secrets);
    } finally {
      secrets.vaultKey.fill(0);
    }
  });
}
