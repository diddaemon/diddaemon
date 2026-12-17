import { type Server } from "node:http";
import { build } from "vite";

/** Compile a React fixture in memory; no production files or build output are written. */
export async function buildFixture(
  entry: string,
  name: string,
  format: "iife" | "es" = "iife",
): Promise<{ code: string }> {
  const output = await build({
    configFile: false,
    resolve: { alias: { cesr: "cesr-ts" } },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    logLevel: "silent",
    build: {
      write: false,
      // Entries that import cesr-ts need top-level await, which only the "es" format supports.
      ...(format === "es" ? { target: "esnext" } : {}),
      lib: { entry, name, formats: [format] },
    },
  });
  const result = Array.isArray(output) ? output[0] : output;
  if (!("output" in result)) {
    throw new Error("Fixture build unexpectedly returned a watcher");
  }
  const bundle = result.output.find((x) => x.type === "chunk");
  if (!bundle) {
    throw new Error(`Browser fixture produced no JavaScript: ${entry}`);
  }
  return bundle;
}

/** Bind a test-owned server to an ephemeral loopback port; close it if startup fails. */
export async function listenFixture(server: Server): Promise<string> {
  try {
    await new Promise<void>((resolve, reject) => {
      /** Reject startup with the listener error; the enclosing catch closes the partially started server. */
      const failed = (error: Error) => reject(error);
      server.once("error", failed);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", failed);
        resolve();
      });
    });
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  } catch (error) {
    await closeFixtureServer(server);
    throw error;
  }
}

/** End held response bodies and join server shutdown, including partially completed setup. */
export async function closeFixtureServer(
  server: Server | undefined,
): Promise<void> {
  if (!server) return;
  server.closeAllConnections();
  if (server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}
