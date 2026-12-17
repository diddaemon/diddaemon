import type { SchemaFetcher } from "../../core/ports/schema-fetcher.ts";

/** How long a schema's OOBI has to answer, and the most bytes it may answer. */
const SCHEMA_FETCH_MS = 10_000;
const SCHEMA_MAX_BYTES = 64 * 1024;

/** Fetches a pinned schema's data OOBI over HTTP: one bounded GET, read to at most 64 KiB. */
export class HttpSchemaFetcher implements SchemaFetcher {
  async fetch(oobi: URL): Promise<Uint8Array> {
    const response = await fetch(oobi, { signal: AbortSignal.timeout(SCHEMA_FETCH_MS) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body!) {
      size += chunk.length;
      if (size > SCHEMA_MAX_BYTES) throw new Error("larger than 64 KiB");
      chunks.push(chunk);
    }
    const raw = new Uint8Array(size);
    chunks.reduce((offset, chunk) => (raw.set(chunk, offset), offset + chunk.length), 0);
    return raw;
  }
}
