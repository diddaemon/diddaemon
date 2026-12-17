/**
 * Loopback ports for servers a test starts later by number. They come from 20000 to 31999, below
 * the ranges Linux (32768 up) and macOS (49152 up) give to outgoing connections. A port the system
 * chose itself (`port: 0`) can be handed to some connection between closing it here and the
 * server's bind, which then fails with "Address already in use".
 */
const FIRST = 20_000, COUNT = 12_000;
let next = Math.floor(Math.random() * COUNT);

/** A port nothing listens on, not given out before in this process. */
export function freePort(): number {
  for (let tried = 0; tried < COUNT; tried++) {
    const port = FIRST + next;
    next = (next + 1) % COUNT;
    try {
      Deno.listen({ hostname: "127.0.0.1", port }).close();
      return port;
    } catch (error) {
      if (!(error instanceof Deno.errors.AddrInUse)) throw error;
    }
  }
  throw new Error("No free test port");
}
