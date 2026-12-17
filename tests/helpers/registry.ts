/**
 * The front the kernel world's agent role publishes through: an HTTP listener before the registry
 * role's loopback listener. It forwards every request unchanged, except the publications a test
 * scripts: the next `/ingest` requests answered with a set status and body instead. While it
 * holds (`hold`), the first publication is forwarded and then left unanswered (a crash after the
 * registrar accepted, before the agent read it), and every later one is left unanswered without
 * being forwarded, until `resume`. It records each publication and how it was answered. A test may
 * also script the next answers to the agents' reads of a tenant's observer (`scriptObserver`).
 */
import { call, type Operation, resource, withResolvers } from "effection";

/**
 * How the front answers one publication or observer read: `body` as JSON, or as CESR bytes with
 * `headers` when it is bytes.
 */
export type Scripted = {
  kind: "answer";
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

/** The response a scripted answer gives. */
function scriptedResponse({ status, body, headers }: Scripted): Response {
  if (!(body instanceof Uint8Array)) return Response.json(body, { status, headers });
  const cesr = { "content-type": "application/cesr", ...headers };
  return new Response(body.slice().buffer, { status, headers: cesr });
}

/** One publication the front saw: the status it answered, and the registrar's own when forwarded. */
export interface Seen {
  answered: number | "held";
  registrar?: { status: number; body: unknown };
  /** What the `probe` read when the publication arrived: the Units of Work open then. */
  open: number;
}

export interface RegistrarFront {
  /** The base the agent role publishes under, `{url}/keri/registry`. */
  url: string;
  /** Answer the next publications as given, in order; the rest are forwarded. */
  script(...answers: Scripted[]): void;
  /** Answer the next reads of an observer as given, in order; the rest are forwarded. */
  scriptObserver(...answers: Scripted[]): void;
  /** Every publication so far. */
  seen: Seen[];
  /** Hold publications from now on: forward the first and answer none, until `resume`. */
  hold(): void;
  /** Forward publications again; the ones held stay unanswered. */
  resume(): void;
  /** Resolves once the first held publication was forwarded and is held. */
  held(): Operation<void>;
}

/** Open the front before the registry role listening at `target()` (read per request). */
export function useRegistrarFront(
  target: () => string,
  probe: () => number = () => 0,
): Operation<RegistrarFront> {
  return resource<RegistrarFront>(function* (provide) {
    const queue: Scripted[] = [];
    const reads: Scripted[] = [];
    const seen: Seen[] = [];
    const holding = withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holdingAll = false;
    let forwardedHeld = false;
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
      const url = new URL(req.url);
      const open = probe();
      const publication = req.method === "POST" && url.pathname.endsWith("/ingest");
      const held = publication && holdingAll;
      if (held && forwardedHeld) {
        await req.body?.cancel();
        seen.push({ answered: "held", open });
        await release.promise;
        return new Response("held", { status: 503 });
      }
      const read = req.method === "POST" && url.pathname.endsWith("/observer/");
      const scriptedRead = read ? reads.shift() : undefined;
      if (scriptedRead) {
        await req.body?.cancel();
        return scriptedResponse(scriptedRead);
      }
      const next = publication && !held ? queue.shift() : undefined;
      if (next) {
        await req.body?.cancel();
        seen.push({ answered: next.status, open });
        return scriptedResponse(next);
      }
      let response: Response;
      try {
        response = await fetch(`${target()}${url.pathname}${url.search}`, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          // @ts-ignore Deno takes duplex for streamed request bodies; lib.dom does not list it.
          duplex: "half",
        });
      } catch {
        if (publication) seen.push({ answered: 502, open });
        return new Response("The registry role is down", { status: 502 });
      }
      if (!publication) return response;
      const text = await response.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch { /* plain-text refusal */ }
      const registrar = { status: response.status, body };
      if (held) {
        forwardedHeld = true;
        seen.push({ answered: "held", registrar, open });
        holding.resolve();
        await release.promise;
        return new Response("held", { status: 503 });
      }
      seen.push({ answered: response.status, registrar, open });
      return new Response(text, { status: response.status, headers: response.headers });
    });
    try {
      yield* provide({
        url: `http://127.0.0.1:${server.addr.port}/keri/registry`,
        script: (...answers) => queue.push(...answers),
        scriptObserver: (...answers) => reads.push(...answers),
        hold() {
          holdingAll = true;
        },
        resume() {
          holdingAll = false;
        },
        seen,
        *held() {
          yield* holding.operation;
        },
      });
    } finally {
      release.resolve();
      yield* call(() => server.shutdown());
    }
  });
}
