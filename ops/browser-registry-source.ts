/**
 * The HTTPS source ops/test-browser.sh gives the registry role's observers, which pull only over
 * HTTPS: the listener of tests/helpers/tls.ts in front of the registry role's loopback port.
 *
 * Usage: deno run -A ops/browser-registry-source.ts <registry-port> <out-file>
 *
 * Writes `{"url", "caFile"}` to <out-file> once the listener is up (the harness sets
 * DIDDAEMON_REGISTRY_URL and DIDDAEMON_REGISTRY_SOURCE_CA from it), then serves until stopped.
 */
import { call, main, suspend } from "effection";
import { useHttpsSource } from "../tests/helpers/tls.ts";

const [port, outFile] = Deno.args;
if (!/^\d+$/.test(port ?? "") || !outFile) {
  console.error("Usage: browser-registry-source.ts <registry-port> <out-file>");
  Deno.exit(1);
}

await main(function* () {
  const source = yield* useHttpsSource(() => `http://127.0.0.1:${port}`);
  const tmp = `${outFile}.tmp`;
  yield* call(async () => {
    await Deno.writeTextFile(tmp, JSON.stringify({ url: source.url, caFile: source.caFile }));
    await Deno.rename(tmp, outFile);
  });
  yield* suspend();
});
