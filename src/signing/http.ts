import { Cigar } from "cesr";

const encoder = new TextEncoder();

export const REFERENCE_HTTP_FIELDS = [
  "@method",
  "@path",
  "signify-resource",
  "signify-timestamp",
] as const;

export const EXTENDED_HTTP_FIELDS = [
  ...REFERENCE_HTTP_FIELDS,
  "signify-query",
  "content-digest",
  "signify-destination",
] as const;

const OPTIONAL_BOUND_FIELDS = ["content-type", "idempotency-key", "diddaemon-tenant"] as const;
const MAX_SIGNATURE_HEADER_BYTES = 4096;
const MAX_SIGNATURE_INPUT_BYTES = 8192;
const MAX_COVERED_FIELDS = 16;

export type OptionalBoundField = (typeof OPTIONAL_BOUND_FIELDS)[number];

export interface HttpSigner {
  readonly verfer: { readonly qb64: string };
  sign(serialized: Uint8Array): { readonly qb64: string };
}

export interface HttpVerifier {
  readonly qb64: string;
  verify(signature: Uint8Array, serialized: Uint8Array): boolean;
}

export type HttpVerifierResolver = (
  resource: string,
  keyid: string,
  rawBody: Uint8Array,
) => HttpVerifier | null | Promise<HttpVerifier | null>;

export interface SignatureParameters {
  created: number;
  expires?: number;
  nonce?: string;
  keyid: string;
  context?: string;
  alg: string;
}

export interface ReferenceSignatureInput {
  name?: string;
  method: string;
  path: string;
  headers: Headers;
  fields: readonly string[];
  signer: HttpSigner;
  parameters: Omit<SignatureParameters, "keyid" | "alg"> & {
    keyid?: string;
    alg?: string;
  };
}

export interface CreatedHttpSignature {
  fields: string[];
  signatureBase: string;
  signatureInput: string;
  signature: string;
}

export interface SignHttpRequestOptions {
  signer: HttpSigner;
  resource: string;
  /** The tenant the request acts in, sent covered as `DIDDaemon-Tenant`. */
  tenant: string;
  maxBodyBytes: number;
  created?: number;
  timestamp?: string;
  expires?: number;
  nonce?: string;
  context?: string;
}

export interface VerifyHttpRequestOptions {
  expectedDestination: string | URL;
  maxBodyBytes: number;
  resolveVerifier: HttpVerifierResolver;
  requiredCoveredHeaders?: readonly OptionalBoundField[];
}

export interface VerifiedHttpRequest {
  request: Request;
  rawBody: Uint8Array;
  resource: string;
  /** The covered `DIDDaemon-Tenant` header, when the request carries one. */
  tenant: string | undefined;
  keyid: string;
  created: number;
  fields: string[];
  signatureBase: string;
}

interface ParsedSignatureInput {
  name: string;
  fields: string[];
  parameters: SignatureParameters;
}

export class HttpSignatureError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HttpSignatureError";
  }
}

/** A request whose body is larger than the verifier's limit, declared or read. */
export class RequestBodyTooLarge extends HttpSignatureError {
  constructor() {
    super("request body is too large");
    this.name = "RequestBodyTooLarge";
  }
}

/**
 * Reproduce the KERIpy/Signify signature base and CESR signage wire format.
 * This low-level entry point exists for pinned reference fixtures. Application
 * requests use signHttpRequest(), whose extended bindings cannot be disabled.
 */
export function createReferenceSignature(input: ReferenceSignatureInput): CreatedHttpSignature {
  const name = input.name ?? "signify";
  assertToken(name, "signature name");
  const fields = input.fields.map((field) => normalizeField(field));
  assertFields(fields);
  const parameters: SignatureParameters = {
    ...input.parameters,
    keyid: input.parameters.keyid ?? input.signer.verfer.qb64,
    alg: input.parameters.alg ?? "ed25519",
  };
  assertParameters(parameters);
  const signatureBase = buildSignatureBase(
    input.method,
    input.path,
    input.headers,
    fields,
    parameters,
  );
  const marker = input.signer.sign(encoder.encode(signatureBase)).qb64;
  const cigar = parseCigar(marker);
  if (cigar.qb64 !== marker) throw new HttpSignatureError("non-canonical CESR signature");

  return {
    fields,
    signatureBase,
    signatureInput: serializeSignatureInput(name, fields, parameters),
    signature: `indexed="?0";${name}="${marker}"`,
  };
}

/** Sign one Request with the mandatory diddaemon V1 extended profile. */
export async function signHttpRequest(
  request: Request,
  options: SignHttpRequestOptions,
): Promise<Request> {
  const maxBodyBytes = bodyLimit(options.maxBodyBytes);
  const snapshot = snapshotRequest(request);
  const rawBody = await readBoundedBody(request, maxBodyBytes);
  const headers = new Headers(snapshot.headers);
  rejectPreexistingGeneratedHeaders(headers);

  const resource = normalizedRequiredValue(options.resource, "resource", 512);
  const created = options.created ?? Math.floor(Date.now() / 1000);
  const timestamp = options.timestamp ?? signifyTimestamp(new Date());
  assertExistingOrSet(headers, "signify-resource", resource);
  assertExistingOrSet(
    headers,
    "signify-timestamp",
    normalizedRequiredValue(timestamp, "timestamp", 128),
  );
  assertExistingOrSet(
    headers,
    "diddaemon-tenant",
    normalizedRequiredValue(options.tenant, "tenant", 64),
  );

  const url = new URL(snapshot.url);
  headers.set("signify-query", url.search);
  headers.set("content-digest", await contentDigest(rawBody));
  headers.set("signify-destination", canonicalHttpOrigin(url));

  const fields = requestFields(headers);
  const signed = createReferenceSignature({
    name: "signify",
    method: snapshot.method,
    path: url.pathname,
    headers,
    fields,
    signer: options.signer,
    parameters: {
      created,
      expires: options.expires,
      nonce: options.nonce,
      context: options.context,
    },
  });
  headers.set("signature-input", signed.signatureInput);
  headers.set("signature", signed.signature);
  return restoreRequest(snapshot, headers, rawBody);
}

/**
 * Verify one Request and return the exact bounded bytes that were authenticated.
 * The resolver receives those bytes for unknown-edge public-evidence validation.
 */
export async function verifyHttpRequest(
  request: Request,
  options: VerifyHttpRequestOptions,
): Promise<VerifiedHttpRequest> {
  const maxBodyBytes = bodyLimit(options.maxBodyBytes);
  const snapshot = snapshotRequest(request);
  const rawBody = await readBoundedBody(request, maxBodyBytes);
  const headers = new Headers(snapshot.headers);
  const signatureInputValue = requiredHeader(headers, "signature-input", MAX_SIGNATURE_INPUT_BYTES);
  const signatureValue = requiredHeader(headers, "signature", MAX_SIGNATURE_HEADER_BYTES);
  const parsed = parseSignatureInput(signatureInputValue);
  if (parsed.name !== "signify") throw new HttpSignatureError("missing signify signature input");
  if (parsed.parameters.alg !== "ed25519") {
    throw new HttpSignatureError("unsupported HTTP signature algorithm");
  }

  const expectedFields = requestFields(headers);
  if (!equalStrings(parsed.fields, expectedFields)) {
    throw new HttpSignatureError("HTTP signature does not cover the exact required fields");
  }
  for (const field of options.requiredCoveredHeaders ?? []) {
    if (!OPTIONAL_BOUND_FIELDS.includes(field)) {
      throw new HttpSignatureError(`unsupported required covered header: ${field}`);
    }
    if (!headers.has(field)) throw new HttpSignatureError(`missing required ${field} header`);
  }

  const url = new URL(snapshot.url);
  const resource = requiredHeader(headers, "signify-resource", 512);
  requiredHeader(headers, "signify-timestamp", 128);
  const tenant = headers.has("diddaemon-tenant")
    ? requiredHeader(headers, "diddaemon-tenant", 64)
    : undefined;
  if (requiredHeader(headers, "signify-query", 4096, true) !== url.search) {
    throw new HttpSignatureError("signed query does not match request query");
  }
  const expectedDigest = await contentDigest(rawBody);
  if (requiredHeader(headers, "content-digest", 128) !== expectedDigest) {
    throw new HttpSignatureError("signed content digest does not match request body");
  }
  const expectedDestination = canonicalHttpOrigin(options.expectedDestination);
  const destination = requiredHeader(headers, "signify-destination", 512);
  if (canonicalHttpOrigin(destination) !== destination || destination !== expectedDestination) {
    throw new HttpSignatureError("signed destination does not match configured external origin");
  }

  const signatureBase = buildSignatureBase(
    snapshot.method,
    url.pathname,
    headers,
    parsed.fields,
    parsed.parameters,
  );
  const marker = parseSignatureHeader(signatureValue, parsed.name);
  const cigar = parseCigar(marker);
  const verifier = await options.resolveVerifier(
    resource,
    parsed.parameters.keyid,
    rawBody.slice(),
  );
  if (!verifier) throw new HttpSignatureError("HTTP signature key is not authorized");
  if (verifier.qb64 !== parsed.parameters.keyid) {
    throw new HttpSignatureError("resolved verifier does not match signature keyid");
  }
  if (!verifier.verify(cigar.raw, encoder.encode(signatureBase))) {
    throw new HttpSignatureError("HTTP request signature is invalid");
  }

  return {
    request: restoreRequest(snapshot, headers, rawBody),
    rawBody,
    resource,
    tenant,
    keyid: parsed.parameters.keyid,
    created: parsed.parameters.created,
    fields: parsed.fields,
    signatureBase,
  };
}

/** A request whose key the verifier decided before looking at the signature. */
export type KnownVerifierOptions = Omit<VerifyHttpRequestOptions, "resolveVerifier">;

/**
 * Verify one Request against a key the caller already decided: the same checks as
 * {@link verifyHttpRequest}, which also refuses a `keyid` other than `verifier`'s.
 */
export function verifyHttpRequestAs(
  request: Request,
  verifier: HttpVerifier,
  options: KnownVerifierOptions,
): Promise<VerifiedHttpRequest> {
  return verifyHttpRequest(request, { ...options, resolveVerifier: () => verifier });
}

/**
 * The `created`, `nonce` and `keyid` a request's `Signature-Input` declares, parsed as strictly as
 * verification parses it. Nothing is verified: the caller checks the cheap facts first.
 */
export function readSignatureParameters(headers: Headers): SignatureParameters {
  const value = requiredHeader(headers, "signature-input", MAX_SIGNATURE_INPUT_BYTES);
  return parseSignatureInput(value).parameters;
}

export function buildSignatureBase(
  method: string,
  path: string,
  headers: Headers,
  fields: readonly string[],
  parameters: SignatureParameters,
): string {
  assertFields(fields);
  assertParameters(parameters);
  const items = fields.map((field) => {
    if (field === "@method") return `"${field}": ${method}`;
    if (field === "@path") return `"${field}": ${path}`;
    if (field.startsWith("@")) throw new HttpSignatureError(`unsupported derived field: ${field}`);
    if (!headers.has(field)) throw new HttpSignatureError(`missing covered ${field} header`);
    return `"${field}": ${headers.get(field)!.trim()}`;
  });
  items.push(`"@signature-params: ${signatureParametersBase(fields, parameters)}"`);
  return items.join("\n");
}

export async function contentDigest(body: Uint8Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", Uint8Array.from(body).buffer),
  );
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return `sha-256=:${btoa(binary)}:`;
}

function requestFields(headers: Headers): string[] {
  const fields: string[] = [...EXTENDED_HTTP_FIELDS];
  for (const field of OPTIONAL_BOUND_FIELDS) if (headers.has(field)) fields.push(field);
  return fields;
}

function parseSignatureInput(value: string): ParsedSignatureInput {
  if (encoder.encode(value).byteLength > MAX_SIGNATURE_INPUT_BYTES) {
    throw new HttpSignatureError("signature-input header is too large");
  }
  const start = value.indexOf("=(");
  const end = value.indexOf(");", start + 2);
  if (start < 1 || end < 0 || value.indexOf("=(", start + 2) >= 0) {
    throw new HttpSignatureError("malformed signature-input header");
  }
  const name = value.slice(0, start);
  assertToken(name, "signature name");
  const fieldWire = value.slice(start + 2, end);
  const fields = fieldWire === "" ? [] : fieldWire.split(" ").map((item) => {
    if (!/^"[@A-Za-z0-9-]+"$/.test(item)) {
      throw new HttpSignatureError("malformed covered field list");
    }
    return item.slice(1, -1);
  });
  if (fields.map((field) => `"${field}"`).join(" ") !== fieldWire) {
    throw new HttpSignatureError("non-canonical covered field list");
  }
  assertFields(fields);
  const parameterItems = splitParameters(value.slice(end + 1));
  const allowedOrder = ["created", "expires", "nonce", "keyid", "context", "alg"];
  if (parameterItems.length === 0 || parameterItems[0][0] !== "created") {
    throw new HttpSignatureError("missing required created signature parameter");
  }
  let prior = -1;
  const values = new Map<string, number | string>();
  for (const [name, raw] of parameterItems) {
    const index = allowedOrder.indexOf(name);
    if (index < 0 || index <= prior || values.has(name)) {
      throw new HttpSignatureError("unsupported or non-canonical signature parameter");
    }
    prior = index;
    if (name === "created" || name === "expires") values.set(name, parseInteger(raw, name));
    else values.set(name, parseStructuredString(raw, name));
  }
  if (!values.has("keyid") || !values.has("alg")) {
    throw new HttpSignatureError("signature-input requires keyid and alg parameters");
  }
  const parameters: SignatureParameters = {
    created: values.get("created") as number,
    expires: values.get("expires") as number | undefined,
    nonce: values.get("nonce") as string | undefined,
    keyid: values.get("keyid") as string,
    context: values.get("context") as string | undefined,
    alg: values.get("alg") as string,
  };
  assertParameters(parameters);
  if (serializeSignatureInput(name, fields, parameters) !== value) {
    throw new HttpSignatureError("non-canonical signature-input header");
  }
  return { name, fields, parameters };
}

function serializeSignatureInput(
  name: string,
  fields: readonly string[],
  parameters: SignatureParameters,
): string {
  const values = [`created=${parameters.created}`];
  if (parameters.expires !== undefined) values.push(`expires=${parameters.expires}`);
  if (parameters.nonce !== undefined) values.push(`nonce=${structuredString(parameters.nonce)}`);
  values.push(`keyid=${structuredString(parameters.keyid)}`);
  if (parameters.context !== undefined) {
    values.push(`context=${structuredString(parameters.context)}`);
  }
  values.push(`alg=${structuredString(parameters.alg)}`);
  return `${name}=(${fields.map((field) => `"${field}"`).join(" ")});${values.join(";")}`;
}

function signatureParametersBase(
  fields: readonly string[],
  parameters: SignatureParameters,
): string {
  const values = [`(${fields.join(" ")})`, `created=${parameters.created}`];
  if (parameters.expires !== undefined) values.push(`expires=${parameters.expires}`);
  if (parameters.nonce !== undefined) values.push(`nonce=${parameters.nonce}`);
  values.push(`keyid=${parameters.keyid}`);
  if (parameters.context !== undefined) values.push(`context=${parameters.context}`);
  values.push(`alg=${parameters.alg}`);
  return values.join(";");
}

function parseSignatureHeader(value: string, name: string): string {
  if (encoder.encode(value).byteLength > MAX_SIGNATURE_HEADER_BYTES) {
    throw new HttpSignatureError("signature header is too large");
  }
  const match = /^indexed="\?0";([A-Za-z][A-Za-z0-9_-]{0,31})="([A-Za-z0-9_-]+)"$/.exec(value);
  if (!match || match[1] !== name) throw new HttpSignatureError("malformed CESR signature header");
  return match[2];
}

function parseCigar(qb64: string): Cigar {
  try {
    const cigar = new Cigar({ qb64 });
    if (cigar.qb64 !== qb64) throw new Error("non-canonical CESR signature");
    return cigar;
  } catch (cause) {
    throw new HttpSignatureError("invalid CESR non-indexed signature", { cause });
  }
}

function splitParameters(value: string): [string, string][] {
  if (!value.startsWith(";")) throw new HttpSignatureError("missing signature parameters");
  const items: string[] = [];
  let quoted = false;
  let escaped = false;
  let start = 1;
  for (let index = 1; index <= value.length; index++) {
    const char = value[index];
    if (index === value.length || (char === ";" && !quoted)) {
      items.push(value.slice(start, index));
      start = index + 1;
      continue;
    }
    if (escaped) {
      escaped = false;
    } else if (char === "\\" && quoted) {
      escaped = true;
    } else if (char === '"') {
      quoted = !quoted;
    }
  }
  if (quoted || escaped || items.some((item) => item === "")) {
    throw new HttpSignatureError("malformed signature parameters");
  }
  return items.map((item) => {
    const equals = item.indexOf("=");
    if (equals < 1) throw new HttpSignatureError("malformed signature parameter");
    return [item.slice(0, equals), item.slice(equals + 1)];
  });
}

function parseStructuredString(value: string, name: string): string {
  if (value.length < 2 || value[0] !== '"' || value.at(-1) !== '"') {
    throw new HttpSignatureError(`${name} must be an HTTP structured string`);
  }
  let decoded = "";
  for (let index = 1; index < value.length - 1; index++) {
    const char = value[index];
    if (char === "\\") {
      const escaped = value[++index];
      if (escaped !== "\\" && escaped !== '"') {
        throw new HttpSignatureError(`invalid escape in ${name}`);
      }
      decoded += escaped;
    } else {
      const code = char.charCodeAt(0);
      if (char === '"' || code < 0x20 || code > 0x7e) {
        throw new HttpSignatureError(`invalid character in ${name}`);
      }
      decoded += char;
    }
  }
  return decoded;
}

function structuredString(value: string): string {
  let escaped = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code > 0x7e) {
      throw new HttpSignatureError("signature parameter contains unsupported characters");
    }
    escaped += char === "\\" || char === '"' ? `\\${char}` : char;
  }
  return `"${escaped}"`;
}

function normalizeField(field: string): string {
  if (field.startsWith("@")) return field;
  return field.toLowerCase();
}

function assertFields(fields: readonly string[]): void {
  if (fields.length === 0 || fields.length > MAX_COVERED_FIELDS) {
    throw new HttpSignatureError("invalid number of covered fields");
  }
  const seen = new Set<string>();
  for (const field of fields) {
    if (!/^(?:@[a-z]+|[a-z0-9][a-z0-9-]*)$/.test(field) || seen.has(field)) {
      throw new HttpSignatureError("invalid or duplicated covered field");
    }
    seen.add(field);
  }
}

function assertParameters(parameters: SignatureParameters): void {
  parseInteger(String(parameters.created), "created");
  if (parameters.expires !== undefined) parseInteger(String(parameters.expires), "expires");
  normalizedRequiredValue(parameters.keyid, "keyid", 512);
  normalizedRequiredValue(parameters.alg, "alg", 64);
  if (parameters.nonce !== undefined) structuredString(parameters.nonce);
  if (parameters.context !== undefined) structuredString(parameters.context);
}

function parseInteger(value: string, name: string): number {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) {
    throw new HttpSignatureError(`${name} must be a non-negative canonical integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new HttpSignatureError(`${name} is outside the safe range`);
  }
  return parsed;
}

function assertToken(value: string, label: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value)) {
    throw new HttpSignatureError(`invalid ${label}`);
  }
}

function normalizedRequiredValue(value: string, label: string, maxBytes: number): string {
  const normalized = value.trim();
  if (!normalized || normalized !== value || encoder.encode(value).byteLength > maxBytes) {
    throw new HttpSignatureError(`invalid ${label}`);
  }
  return normalized;
}

function requiredHeader(
  headers: Headers,
  name: string,
  maxBytes: number,
  allowEmpty = false,
): string {
  if (!headers.has(name)) throw new HttpSignatureError(`missing ${name} header`);
  const value = headers.get(name)!;
  if (allowEmpty && value === "") return value;
  return normalizedRequiredValue(value, `${name} header`, maxBytes);
}

function canonicalHttpOrigin(value: string | URL): string {
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch (cause) {
    throw new HttpSignatureError("invalid HTTP destination", { cause });
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new HttpSignatureError("destination must be an HTTP origin");
  }
  return url.origin;
}

function signifyTimestamp(now: Date): string {
  return now.toISOString().replace("Z", "000+00:00");
}

function bodyLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new HttpSignatureError("invalid body limit");
  return value;
}

async function readBoundedBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && parseInteger(declared, "content-length") > limit) {
    throw new RequestBodyTooLarge();
  }
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel("request body is too large");
        throw new RequestBodyTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

interface RequestSnapshot {
  url: string;
  method: string;
  headers: Headers;
  hadBody: boolean;
  cache: RequestCache;
  credentials: RequestCredentials;
  integrity: string;
  keepalive: boolean;
  mode: RequestMode;
  redirect: RequestRedirect;
  referrer: string;
  referrerPolicy: ReferrerPolicy;
  signal: AbortSignal;
}

function snapshotRequest(request: Request): RequestSnapshot {
  if (request.bodyUsed) throw new HttpSignatureError("request body was already consumed");
  return {
    url: request.url,
    method: request.method,
    headers: new Headers(request.headers),
    hadBody: request.body !== null,
    cache: request.cache,
    credentials: request.credentials,
    integrity: request.integrity,
    keepalive: request.keepalive,
    mode: request.mode,
    redirect: request.redirect,
    referrer: request.referrer,
    referrerPolicy: request.referrerPolicy,
    signal: request.signal,
  };
}

function restoreRequest(snapshot: RequestSnapshot, headers: Headers, body: Uint8Array): Request {
  return new Request(snapshot.url, {
    method: snapshot.method,
    headers,
    body: snapshot.hadBody ? Uint8Array.from(body).buffer : undefined,
    cache: snapshot.cache,
    credentials: snapshot.credentials,
    integrity: snapshot.integrity,
    keepalive: snapshot.keepalive,
    mode: snapshot.mode,
    redirect: snapshot.redirect,
    referrer: snapshot.referrer,
    referrerPolicy: snapshot.referrerPolicy,
    signal: snapshot.signal,
  });
}

function rejectPreexistingGeneratedHeaders(headers: Headers): void {
  for (
    const name of [
      "signature",
      "signature-input",
      "signify-query",
      "content-digest",
      "signify-destination",
    ]
  ) {
    if (headers.has(name)) throw new HttpSignatureError(`request already has ${name} header`);
  }
}

function assertExistingOrSet(headers: Headers, name: string, value: string): void {
  if (headers.has(name) && headers.get(name) !== value) {
    throw new HttpSignatureError(`conflicting ${name} header`);
  }
  headers.set(name, value);
}

function equalStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
