import { isApiPath } from "./routes.ts";
import { jsonReply } from "./reply.ts";

/** The request headers a signed API call carries (docs/http-request-signing.md). */
const signedRequestHeaders = [
  "Content-Type",
  "Idempotency-Key",
  "DIDDaemon-Tenant",
  "Signify-Resource",
  "Signify-Timestamp",
  "Signify-Query",
  "Signify-Destination",
  "Content-Digest",
  "Signature-Input",
  "Signature",
].join(", ");

/** Whether a request to `path` is a browser's call to the API from another origin. */
function isCrossOriginApiCall(path: string, origin: string | null, publicOrigin: string) {
  return isApiPath(path) && origin !== null && origin !== publicOrigin;
}

/**
 * The API's CORS policy. Web apps on the allowed origins call the API through the client library;
 * the service-led account and schema OOBIs they resolve are under /keri/agent/{agent AID}, which
 * the KERI forwarder answers by the same rule. Sets the CORS headers on `headers` and answers a
 * refused origin (403) or a preflight (204); undefined when the request goes on.
 */
export function apiCors(
  request: Request,
  path: string,
  publicOrigin: string,
  allowedOrigins: ReadonlySet<string> | undefined,
  headers: Headers,
): Response | undefined {
  const origin = request.headers.get("origin");
  if (!isCrossOriginApiCall(path, origin, publicOrigin)) return undefined;
  if (!allowedOrigins?.has(origin!)) {
    return jsonReply(headers, { message: "Origin not allowed." }, 403);
  }
  headers.set("access-control-allow-origin", origin!);
  headers.set("vary", "Origin");
  headers.set("access-control-expose-headers", "Retry-After");
  if (request.method !== "OPTIONS") return undefined;
  headers.set("access-control-allow-methods", "GET, POST");
  headers.set("access-control-allow-headers", signedRequestHeaders);
  headers.set("access-control-max-age", "600");
  return new Response(null, { status: 204, headers });
}
