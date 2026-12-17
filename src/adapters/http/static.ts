import { call, type Operation } from "effection";
import { jsonReply } from "./reply.ts";
import { isApiPath } from "./routes.ts";

/** Content types of the built browser client's files, by extension. */
const staticTypes: Record<string, string> = {
  js: "text/javascript",
  css: "text/css",
  woff2: "font/woff2",
  svg: "image/svg+xml",
  html: "text/html",
};

/** The browser client's pages, each served by its single-page app. */
const PAGES: ReadonlySet<string> = new Set([
  "/",
  "/signup",
  "/login",
  "/verify-email",
  "/recover",
  "/account",
]);
/** A tenant's prefix on a page path, `/t/{tenant}`. */
const TENANT_PREFIX = /^\/t\/[^/]+(?=\/)/;
/** A built asset: a content-hashed script, stylesheet, font or image. */
const ASSET = /^\/assets\/[A-Za-z0-9_.-]+\.(js|css|woff2|svg)$/;
/** The methods a page or asset answers. */
const READS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/** Whether `path` is a page of the browser client, with or without a tenant's prefix. */
export const isPagePath = (path: string) => PAGES.has(path.replace(TENANT_PREFIX, ""));

/**
 * Whether `path` is the public landing page: one exact path, never tenant-prefixed; Caddy serves
 * it as the apex site's root.
 */
export const isLandingPath = (path: string) => path === "/landing";

/** Whether `path` is a built asset. */
export const isAssetPath = (path: string) => ASSET.test(path);

/** Whether a request reads a static file: a page, the landing page or an asset, outside the API. */
export const isStaticRequest = (method: string, path: string) =>
  READS.has(method) && !isApiPath(path);

/** The built file that answers `path`, or undefined when it names none. */
function staticFile(path: string): string | undefined {
  if (isAssetPath(path)) return path.slice(1);
  if (isLandingPath(path)) return "landing/index.html";
  if (isPagePath(path)) return "index.html";
  return undefined;
}

/**
 * A page, the landing page or an asset from the built browser client in `directory`. Asset names
 * carry a content hash. The landing page carries no account data, so it may be cached if
 * revalidated; app pages stay no-store.
 */
export function* serveStatic(
  request: Request,
  path: string,
  directory: string,
  headers: Headers,
): Operation<Response> {
  const file = staticFile(path);
  if (!file) return jsonReply(headers, { message: "Not found." }, 404);
  try {
    const bytes = yield* call(() => Deno.readFile(`${directory}/${file}`));
    const extension = file.slice(file.lastIndexOf(".") + 1);
    headers.set("content-type", staticTypes[extension] ?? "text/html");
    if (isAssetPath(path)) headers.set("cache-control", "public, max-age=31536000, immutable");
    if (isLandingPath(path)) headers.set("cache-control", "no-cache");
    return new Response(request.method === "HEAD" ? null : bytes, { headers });
  } catch {
    return jsonReply(headers, { message: "Browser client has not been built." }, 503);
  }
}
