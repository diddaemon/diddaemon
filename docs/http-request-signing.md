# HTTP signing reference and V1 decisions

Source review: September 14, 2026. Reference notes; no claim of independent HTTP-signature
interoperability tests.

The implementation model is the KERIpy / KERIA / Signify TS signed-header feature. This refers to
signed headers, not the separate ESSR encrypted-request transport. Version 1 also chose edge
replacement on email change, denial of revoked keys without reactivation, ordinary KERIpy inception
events, and permissive protocol mailbox retrieval for V1.

## What the reference actually signs

The inspected Signify TS default fields, in order, are:

```text
@method
@path
signify-resource
signify-timestamp
```

KERIA's default emitter lists resource before method/path; the covered field list carries the order
used to construct each signature. The signature base also includes `created`, `keyid`, `alg`, and
any supplied optional `expires`, `nonce` or `context` parameters. Ed25519 signs the UTF-8 signature
base. KERI `Signature-Input` and `Signature` headers carry the result, with a `signify` marker and a
non-indexed CESR-qualified signature. The signer resource identifies the AID; the verifier must
resolve an authorized key rather than trusting a caller-supplied `keyid` alone.

Signify TS passes `new URL(request.url).pathname` to the signer. KERIA verifies against
`request.path`. **The default does not sign the complete URL:** scheme, host and query string are
not in that field list. Neither the request body nor a digest of it is covered by default.

The inspected signed-header verifiers reconstruct `created`, `expires` and `nonce` when present, but
do not enforce an age limit, expiry comparison or nonce replay ledger. KERIpy's `siginput()`
supports optional parameters and caller-selected ordinary headers; merely signing a timestamp does
not implement request freshness. These are observations about the inspected routines, not a claim
that every operation in KERIA lacks other authorization or idempotency checks.

There are serialization differences from final RFC 9421. For example, the KERIpy/Signify signature
base uses a line shaped like `"@signature-params: (...)..."`, whereas RFC 9421 quotes the component
name separately and serializes a structured inner list. The KERI signature header also uses its own
CESR signage representation. Reuse the actual KERI profile and test its bytes; do not assume an
arbitrary [RFC 9421 library](https://www.rfc-editor.org/rfc/rfc9421.html#section-2.5) is a drop-in
replacement solely because the APIs use the same header names.

## Selected implementation order: exact baseline, then added bindings

Accepted September 14: **copy the existing format and signed content completely before extending
it**. First reproduce reference headers, field ordering, header normalization, timestamp/created
format, key identifier behavior, algorithm metadata, signature-base serialization and CESR signage
with fixed fixtures from the inspected implementations. In particular, preserve the reference's
signature-params encoding rather than silently replacing it with final RFC 9421 serialization. Use
Signify's default request field order above for the client emitter; reproduce KERIA's own emitter
order in its reference fixtures. Verification reconstructs the order declared by the signed input.
This is a compatibility proof before adding application-specific fields.

Then append query/body/destination bindings through ordinary covered headers using the unchanged
codec. V1 implementation defaults for those additional fields are:

| Appended covered header | Value and verification rule                                                                                                                                                                                                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signify-query`         | The outgoing URL's serialized query, including `?` when nonempty; empty value when absent. Compare with the received request query. Preserve parameter order, duplicate parameters and percent encoding; do not sort or decode/re-encode it.                                                               |
| `content-digest`        | `sha-256=:BASE64_DIGEST:` of the exact transmitted content bytes, including the empty body. Compute before JSON/CESR parsing and compare with the signed header; never hash a reserialized object.                                                                                                         |
| `signify-destination`   | The canonical external HTTP origin (scheme, host, effective port) the request is sent to. Compare against configured allowed external origin/routing context, not just the caller's header or an untrusted forwarded-host value. Existing `@path` and `signify-query` bind the rest of the request target. |
| `diddaemon-tenant`      | The tenant the request acts in (`DIDDaemon-Tenant`), set by the signer from its session and covered after `content-type` and `idempotency-key`. Covered whenever present, so it cannot be added, removed or changed after signing, and a request signed for one tenant cannot be replayed under another's. |

The digest field uses
[RFC 9530 Content-Digest](https://www.rfc-editor.org/rfc/rfc9530.html#section-2) syntax with
SHA-256. This does not change KERI's signature serialization. Append fields in the order shown.
Reject missing, duplicated or conflicting binding headers. The signature verifier must require their
presence in the covered field list and compare them with the actual request; a signature over a
false body digest alone does not bind the real body. Pin empty-body/query, escaped paths, repeated
query keys, nondefault ports and reverse-proxy routing in fixtures. Use known external-origin
configuration through proxies, without blindly trusting forwarded headers.

Keep each route's existing supported media types and body limits. If a route dispatches between body
parsers using Content-Type, cover that header as well; do not allow the same signed bytes to be
reinterpreted through a changed media type. Preserve raw content bytes through verification;
unsupported content transformations must fail rather than silently changing what was signed.

The baseline codec remains usable for reference tests, but protected production routes require the
extended profile. Do not expose a reference-only fallback that bypasses the additional bindings.
Existing public mailbox/static/provider-webhook exemptions remain separate routes.
`diddaemon-tenant` is required on every signed `/v1` request by the gateway (400 `tenant_required`
without it), though the codec itself covers it whenever present.

### No HTTP replay enforcement in V1

**One exception: management requests are fresh.** A request signed by a tenant's manager (the
tenant's bound AID, on the Tenancy API, including the operator's) is refused 401 `stale_request`
when its signed `created` is more than 300 seconds from the host's clock, in either direction
(`MANAGEMENT_FRESHNESS_SECONDS` in `src/core/app/authenticator.ts`). A replayed re-bind or
un-suspend would undo a newer one. This is a freshness check on `created`, not a nonce ledger:
inside the window an unchanged request still authenticates again. The caller's clock must be within
five minutes of the host's. Every other rule in this section holds for edge requests as written.

Retain and cryptographically cover the reference's timestamp/created metadata. Do not enforce
signature age, clock skew, expiry windows, nonce uniqueness, signature-use tracking or request
replay rejection. The client need not produce a nonce or add an expiry parameter. Such enforcement
is V2. Parsing a reference parameter and verifying its signed bytes must not introduce an age gate.
An unchanged old request can authenticate again if its key is still authorized and its bindings
match; tests should demonstrate that this is not rejected by an accidental replay layer.

Keep existing business-operation IDs, exact-retry idempotency, one-time email ownership/recovery
proofs and KERI accepted-event reconciliation. Those are existing application semantics, not a
license to create a generic HTTP replay cache. V1 makes no global exactly-once or replay-resistance
claim. Signature verification still rejects altered bytes and current authorization still rejects
revoked keys.

## V1 mailboxes: open retrieval, consumer-local cursors

Use KERIpy-style protocol receive mailboxes without additional hardening. Messages are stored by
topic and ordinal; a consumer requests from its own position and advances its local cursor after
processing. Reading is non-destructive; different consumers can process the same messages and
advance independently. The server's per-response iterator can advance while streaming, but it is not
an authoritative shared consumer cursor or processing acknowledgment.

KERIpy's `Mailboxer` stores topic ordinals and `MailboxIterable` streams them. Its `Poller` keeps
positions in the consumer's local database and resumes at the saved ordinal plus one. The reference
poller updates after handing a message to its local queue; this is not an end-to-end exactly-once
processing guarantee. For diddaemon, advance the consumer's own position after its processing step;
a crash before saving can cause ordinary re-reading.

Do not add owner ACLs, per-mailbox request authentication, consumer registration, server-maintained
consumer positions, acknowledgments, locks, leases, read-triggered deletion, coordinated consumption
or a special retry/dead-letter framework. Everything beyond existing mailbox behavior belongs to V2.
Keep existing protocol framing and transport/storage bounds. This does not restore the removed
customer mailbox-hosting product.

Account/email workflows remain separate. The SMTP proof-delivery outbox is not the protocol receive
mailbox. Continue to avoid publishing private profile payloads and redeemable email tokens as
protocol messages. Proof redemption still authorizes the exact proposed edge/operation, while public
status and KEL retrieval need no owner-only receipt capability. Consumers verify existing KERI
evidence before using a result; that is message processing, not a mailbox access-control gate.

## Inception and derivation status

Use ordinary KERIpy inception construction and standard CESR evidence for the selected edge type;
there is no custom diddaemon inception format to invent. Match the reference event fields and verify
the inception signature with the derived key.

The derivation algorithm, canonicalization, labels and work factors are already defined in the
[derivation design](client-edge-key-derivation.md). Concrete fixtures containing independently
checked expected 16-byte intermediate values, 32-byte seeds, public keys and AIDs remain test work.
That is qualification of the accepted recipe, not another request to choose a KDF. The authority
experiment's synthetic keys are not end-to-end password/email derivation vectors.

## Source pins

| Repository | Inspected HEAD                             | Relevant source                                                                                                                                            |
| ---------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| KERIpy     | `bab95c16e949b61398129a3e41a8f68bad84c94f` | `src/keri/end/ending.py`: `siginput`, `desiginput`, signage; `src/keri/core/eventing.py`: `processQuery`; `src/keri/app/indirecting.py`: mailbox iterables |
| KERIA      | `86e21cbdf98dcc75817e16708879c3c5a9b41cb8` | `src/keria/core/authing.py`: `SignedHeaderAuthenticator`                                                                                                   |
| Signify TS | `eb753fbf1cd96be527c6f0e3f47b3387e2e671f2` | `src/keri/core/authing.ts`, `src/keri/core/httping.ts`, `src/keri/app/clienting.ts`: `createSignedRequest`                                                 |

These are the inspected local checkouts, not claims about the latest published packages. The
relevant signing files matched their HEAD revisions. KERIA had unrelated local changes, which were
neither modified nor treated as part of this reference.
