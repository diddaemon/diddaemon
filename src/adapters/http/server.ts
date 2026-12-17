import { call, type Operation, race, resource, sleep, type Task, useScope } from "effection";
import { type AppOptions, createApp } from "./app.ts";
import { securityHeaders } from "./security.ts";

function unavailable(message: string, status = 503) {
  const headers = securityHeaders();
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify({ message }), { status, headers });
}

/**
 * The most requests the app handles at once; past it a request is answered 503 at once. The app
 * proxies every custody and service agent request under `/keri/`, so the cap fits a host of
 * a thousand open agents. A proxied request counts until the role's response headers arrive; a
 * streamed body (a mailbox poll) does not hold a slot.
 */
export const MAX_ACTIVE_REQUESTS = 1024;

/**
 * `response` with its body ended with an error when `stop` aborts. A streamed body (a mailbox
 * poll, held open for minutes) outlives the request task that produced it, and Deno's
 * `server.shutdown()` waits for every body to finish: unended, it waits for the client.
 * Cancelling the source here also releases what feeds it (the forwarded fetch to a role).
 */
function endOnStop(response: Response, stop: AbortSignal): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let finish = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const ended = () => {
        controller.error(stop.reason);
        reader.cancel(stop.reason).catch(() => {});
      };
      stop.addEventListener("abort", ended, { once: true });
      finish = () => stop.removeEventListener("abort", ended);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        finish();
        controller.close();
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Service scope owns the HTTP listener, and request tasks. */
export function* serveHttp(
  options: AppOptions & { hostname: string; port: number },
): Operation<{ url: string }> {
  return yield* resource(function* (provide) {
    const scope = yield* useScope();
    const handler = createApp(options);
    let activeRequests = 0;
    let stopping = false;
    const stop = new AbortController();
    const requests = new Set<Task<Response>>();
    const server = Deno.serve({
      hostname: options.hostname,
      port: options.port,
      onListen: () => {},
    }, (request, info) => {
      if (stopping || activeRequests >= MAX_ACTIVE_REQUESTS) {
        return unavailable("Service busy. Please retry shortly.");
      }
      activeRequests++;
      const task = scope.run(function* () {
        return yield* race([
          handler(request, info.remoteAddr.hostname),
          call(function* () {
            yield* sleep(30000);
            return unavailable(
              "Request timed out. Retry the same request to check accepted work.",
              504,
            );
          }),
        ]);
      });
      requests.add(task);
      // Deno's callback is the Promise boundary; cancellation propagates into Effection.
      const abort = () => {
        void task.halt();
      };
      request.signal.addEventListener("abort", abort, { once: true });
      return Promise.resolve(task).then((response) => endOnStop(response, stop.signal)).catch(() =>
        unavailable("Request cancelled. Retry the same request to check accepted work.")
      ).finally(() => {
        activeRequests--;
        requests.delete(task);
        request.signal.removeEventListener("abort", abort);
      });
    });
    try {
      yield* provide({ url: `http://${options.hostname}:${server.addr.port}` });
    } finally {
      stopping = true;
      stop.abort(new Error("The service is stopping."));
      for (const task of requests) yield* task.halt();
      yield* call(() => server.shutdown());
    }
  });
}
