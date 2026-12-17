/**
 * Where the core fetches a credential schema a manager pins by its data OOBI. An adapter answers
 * the bytes the OOBI serves, bounded in time and size, or throws an error whose message says why
 * it could not; the core decides what the bytes are.
 */
export interface SchemaFetcher {
  fetch(oobi: URL): Promise<Uint8Array>;
}
