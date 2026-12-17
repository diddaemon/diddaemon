import { call, type Operation } from "effection";
import { publicPath } from "../../core/public-urls.ts";

export interface KeriForwarding {
  /** The public origin, always allowed to call the forwarded prefixes from a browser. */
  origin: string;
  /**
   * Loopback base URL of each forwarded role. Without a registry role, `/keri/registry/*`
   * answers 404.
   */
  roleUrls: { agent: string; custody: string; registry?: string };
  /** Further browser origins allowed to call them. */
  allowedOrigins: ReadonlySet<string>;
}

// The request headers the keri-ts host's own CORS policy allows (hosting/src/http/policy.ts).
const allowHeaders = [
  "Content-Type",
  "CESR-ATTACHMENT",
  "CESR-DESTINATION",
  "CESR-Genus",
  "Authorization",
  "Oobi-Aid",
].join(", ");
const exposeHeaders = ["Content-Type", "KERI-AID", "Oobi-Aid"].join(", ");

const roles = ["agent", "custody", "registry"] as const;

/**
 * Forward `/keri/agent/*`, `/keri/custody/*` and `/keri/registry/*` (each tenant's registrar and
 * observer) to the role's loopback listener at the same path:
 * method, headers, streamed body and response pass through unchanged, under the browser-origin and
 * CORS policy here. The role listener serves the full public path itself and decides everything
 * after the role (which AID, suffix and method), so a direct route to it has the same surface.
 * An AID no account has is answered 404 by the role listener.
 */
export class KeriForwarder {
  constructor(private readonly options: KeriForwarding) {}

  /** Forwards one request under `/keri/`, or returns undefined for any other path. */
  *forward(request: Request): Operation<Response | undefined> {
    const url = new URL(request.url);
    const role = roles.find((name) =>
      url.pathname === publicPath(name) || url.pathname.startsWith(`${publicPath(name)}/`)
    );
    if (!role) return undefined;
    const { options } = this;
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== options.origin && !options.allowedOrigins.has(origin)) {
      return Response.json({ message: "Origin not allowed." }, { status: 403 });
    }
    const cors = new Headers();
    if (origin !== null) {
      cors.set("access-control-allow-origin", origin);
      cors.set("vary", "Origin");
    }
    if (request.method === "OPTIONS") {
      cors.set("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
      cors.set("access-control-allow-headers", allowHeaders);
      cors.set("access-control-max-age", "600");
      return new Response(null, { status: 204, headers: cors });
    }
    cors.set("access-control-expose-headers", exposeHeaders);
    try {
      const base = options.roleUrls[role];
      if (!base) return new Response("Not Found", { status: 404, headers: cors });
      const target = new URL(url.pathname + url.search, base);
      const upstream = yield* call(() =>
        fetch(target, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          signal: request.signal,
          redirect: "manual",
          // @ts-ignore Deno takes duplex for streamed request bodies; lib.dom does not list it.
          duplex: "half",
        })
      );
      const headers = new Headers(upstream.headers);
      if (origin !== null) { for (const [name, value] of cors) headers.set(name, value); }
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers,
      });
    } catch {
      // With the CORS answer, so a cross-origin caller can read the failure.
      return Response.json({ message: "The KERI role is unavailable." }, {
        status: 502,
        headers: cors,
      });
    }
  }
}
