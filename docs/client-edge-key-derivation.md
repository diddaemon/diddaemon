# Client edge key derivation

Status: accepted design, September 13, 2026; clarified and implemented September 14. Independent
Python vectors, focused TypeScript parity checks, a production browser bundle and Chromium runtime
derivation pass. Full account-flow integration remains under test.

The recipe and parameters below are already defined. The independently generated fixture is
[`tests/fixtures/edge_derivation.json`](../tests/fixtures/edge_derivation.json); its Python
generator is [`tests/fixtures/edge_derivation.py`](../tests/fixtures/edge_derivation.py). Use
standard KERIpy inception construction and CESR evidence. Email change replaces the edge; an old
password/email combination that reproduces a revoked key is denied authorized access, without
reactivation.

A client edge AID has exactly one KEL event: its inception, which commits to no next key, so the
edge can never rotate. Its one encoding is a non-transferable `B` key that is also the AID (see
"Edge establishment boundary", `src/client/edge-evidence.ts`). V1 keeps the edge until replacement;
password-loss recovery discards its active authority and creates a replacement while preserving the
multisig root. Root rotations use custodian prior-next authority and a signature satisfying the
proposed ordinary threshold. The edge inception evidence is fixed below.

For V1 replacement, run the accepted derivation profile with the supplied password and canonical
email at its initial coordinates. A changed password/email can produce a new edge key; if the result
is revoked, refuse it. Do not change the generation or stem automatically to evade denial. The
diagrams below remain the V1 recipe, including standard Signer transferability behavior; no extra
type-specific KDF input is introduced by choosing standard inception.

Any successor derivation from the same Salter input would need an explicit durable edge-generation
coordinate, not a date salt or another random secret. Coordinated edge/root rotation and historical
initial-key parameter lookup are V2 and do not block V1.

This profile derives a client-controlled KERI edge from a password, canonical email and fixed public
protocol parameters. This document describes the accepted derivation pipeline, including the exact
roles of `Salter.raw`, `stretch()`, `crypto_pwhash()` and `Signer.raw`. The edge it derives is the
one the [README](../README.md) describes.

**Scope: client edge AIDs only.** The fixed stem, initial indices, password/email input and
client-memory-only secret lifetime below are not a general custodian or server key-management
policy. Custodian APIs must retain access to `pidx` and the other derivation coordinates when
managing server-side members and multisigs. They must not inherit the edge's fixed stem or suppress
`pidx` merely because the edge helper does not use it. Optional server-signer custody is also
outside this client derivation profile.

There are two Argon2id calls. The first hardens the user's password with a public email-derived
salt. Its 16-byte secret output becomes the salt argument of KERIpy's second Argon2id call, whose
password argument is a public indexed path. The second call produces a 32-byte Ed25519 signing seed.
No additional random secret or server-provided salt is required.

## Complete flow: ASCII

Both diagrams describe the same computation on the client. Public values remain subject to the
application's privacy rules; "public" here means they provide no secret entropy to the KDF.

```text
Password [SECRET]                       Tenant + email + fixed label [PUBLIC]
        |                                          |
Reject malformed Unicode                Validate tenant; canonicalize email
NFC normalize; validate limits          label = "diddaemon/edge-derivation/v2"
UTF-8 encode                                       |
        |                               Length-prefix label, tenant, email
        |                               SHA-256; take first 16 bytes
        |                                          |
 passwordBytes                            publicSalt [16 PUBLIC bytes]
        |                                          |
        +-- password --+             +-- salt -----+
                       |             |
                       v             v
                   Argon2id #1: diddaemon password KDF
                   version=19, memory=65536 KiB
                   passes=3, lanes=4, output=16 bytes
                                  |
                         derivedSecret [16 SECRET bytes]
                                  |
                         Salter(raw=derivedSecret)
                         self.raw = derivedSecret
                                  |
                                  |           Fixed stem + edge indices [PUBLIC]
                                  |           stem = "diddaemon/edge/v1/"
                                  |           ridx=0, kidx=0, i=0
                                  |                         |
                                  |           SaltyCreator constructs path:
                                  |           stem + hex(ridx) + hex(kidx+i)
                                  |                         |
                                  |           "diddaemon/edge/v1/00"
                                  |                         |
                                  |           Salter.signer(path=path,
                                  |             code=Ed25519_Seed,
                                  |             tier="low", temp=False)
                                  |                         |
                                  |           stretch(size=32, path=path,
                                  |             tier="low", temp=False)
                                  |                         |
                                  |                path -> UTF-8
                                  |                         |
                                  +-- salt -----+  +-- passwd
                                                |  |
                                                v  v
                                  crypto_pwhash: Argon2id #2
                                  outlen=32
                                  passwd=path bytes
                                  salt=self.raw
                                  opslimit=2
                                  memlimit=67108864 bytes
                                  alg=ARGON2ID13
                                                |
                                       seed [32 SECRET bytes]
                                                |
                                       Signer(raw=seed,
                                         code=Ed25519_Seed,
                                         transferable=False)
                                                |
                                       crypto_sign_seed_keypair(seed)
                                                |
                                  Signing material [SECRET]
                                  Verfer/public key [PUBLIC]
                                                |
                                  Edge inception/AID construction
                                  B basic with no next key, or E AID with
                                  D current key and /11 next-key commitment
```

`Salter.signer()` calls `stretch()` on the Salter instance holding `derivedSecret`, then constructs
`Signer` from the returned seed. The instance's `self.raw` is an input to the second KDF even though
it is not a separate argument to `stretch()`.

## Complete flow: Mermaid

```mermaid
flowchart TD
    password["Password: SECRET"] --> normalize["Reject malformed Unicode; NFC; validate limits; UTF-8"]
    normalize --> passwordBytes["passwordBytes: SECRET"]
    email["Email: PUBLIC KDF input"] --> canonical["Canonicalize; UTF-8"]
    tenant["Tenant name: PUBLIC KDF input"] --> framing
    label["PUBLIC label: diddaemon/edge-derivation/v2"] --> framing
    canonical --> framing["UTF-8 label, tenant and email; prefix each byte length with uint32be"]
    framing --> hash["SHA-256; first 16 bytes"]
    hash --> publicSalt["publicSalt: 16 PUBLIC bytes"]

    passwordBytes -->|password| outer["Argon2id #1: version 19; 65536 KiB; 3 passes; 4 lanes; output 16"]
    publicSalt -->|salt| outer
    outer --> derivedSecret["derivedSecret: 16 SECRET bytes"]
    derivedSecret --> salter["Salter raw = derivedSecret"]

    stem["PUBLIC stem: diddaemon/edge/v1/"] --> creator
    indices["PUBLIC edge indices: ridx=0; kidx=0; i=0"] --> creator
    creator["SaltyCreator: stem + hex ridx + hex kidx+i"] --> path["PUBLIC path: diddaemon/edge/v1/00"]
    salter -->|instance| signerCall["Salter.signer: Ed25519_Seed; low; temp=False"]
    path -->|path| signerCall
    signerCall --> stretch["stretch: size=32; path; low; temp=False"]
    stretch -->|size to outlen; path to passwd; tier to work factors| inner
    salter -->|self.raw to salt| inner
    inner["crypto_pwhash / Argon2id #2: outlen=32; passwd=UTF-8 path; salt=self.raw; opslimit=2; memlimit=67108864 bytes; ARGON2ID13"]
    inner --> seed["seed: 32 SECRET bytes"]
    seed --> signer["Signer raw = seed; code=Ed25519_Seed; transferable=False"]
    signer --> keypair["crypto_sign_seed_keypair: deterministic Ed25519 keypair generation"]
    keypair --> privateKey["Signing material: SECRET"]
    keypair --> verfer["Verfer/public key: PUBLIC"]
    verfer -.-> aid["Edge inception: B basic AID with no next key"]
```

## First stage: password, tenant and email to `Salter.raw`

The fixed label is a protocol constant, not a release number or deployment hostname. All compatible
clients use the same bytes. Changing the label, normalization or KDF parameters changes the derived
key; normal application upgrades must preserve them.

| Input    | Accepted rule                                                                                                                                                                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Email    | ASCII only. Strip surrounding ASCII spaces and tabs; lowercase ASCII letters throughout; reject remaining whitespace/control characters. Preserve dots and `+suffix`; no provider-specific rewriting.                                                                          |
| Password | Reject malformed Unicode before encoding. NFC normalize; preserve case and all spaces. Never trim or truncate. Require at least 15 Unicode code points after normalization and at most 1,024 UTF-8 bytes, enforced locally.                                                    |
| Tenant   | The tenant the account is in, matching `^[a-z][a-z0-9-]{1,30}[a-z0-9]$` (diddaemon's self-service accounts are `default`). The same email and password derive a different edge in each tenant, so one person's accounts at two relying parties are not linked by a shared key. |
| Label    | Literal UTF-8 `diddaemon/edge-derivation/v2`. Version 1 framed only the label and the email.                                                                                                                                                                                   |
| KDF      | Argon2id version 19 (`0x13`), 65,536 KiB, 3 passes, 4 lanes, 16-byte output. Optional secret and associated data are empty.                                                                                                                                                    |

Email case folding is an application policy: addresses distinguished by local-part case are not
separate identities under this profile. Unicode email addresses are outside this V1 profile.

```text
label = UTF8("diddaemon/edge-derivation/v2")
tenant = UTF8(tenantName)
email = UTF8(canonicalEmail)
passwordBytes = UTF8(NFC(password))

publicSalt = SHA256(
    uint32be(length(label)) || label ||
    uint32be(length(tenant)) || tenant ||
    uint32be(length(email)) || email
)[0:16]

derivedSecret = Argon2id(
    password = passwordBytes,
    salt = publicSalt,
    version = 19,
    memoryKiB = 65536,
    passes = 3,
    lanes = 4,
    outputBytes = 16
)

salter = Salter(raw=derivedSecret)
```

Lengths count bytes, `uint32be` is an unsigned four-byte big-endian integer, and `||` concatenates
bytes. All validation precedes derivation. Request 16 bytes from Argon2 directly; truncating a
32-byte Argon2 output does not produce the same result. Constructing `Salter` with these raw bytes
wraps them as `Salt_128`; it performs no random generation or additional KDF call.

The public salt is computed locally and never needs to be stored or retrieved. `derivedSecret` is
also recomputed locally, but is secret. No account UUID, generation, device counter or server
entropy enters this first stage.

## Second stage: `Salter` and path to `Signer.raw`

For the initial single key, use `stem="diddaemon/edge/v1/"`, `ridx=0`, `kidx=0`, and offset `i=0`.
The resulting path is `diddaemon/edge/v1/00`. The edge commits to no successor key, so no other path
is derived.

For this edge profile, KERIpy uses the nonempty stem instead of `pidx`. Indices belong to the edge's
key sequence, not the custodial multisig's KEL sequence number, an account generation or an HTTP
request counter. Within a correctly advancing sequence, `kidx` accumulates key counts; paths are
generated from known context rather than parsed backward. This V1 design does not introduce
arbitrary stem allocation or device enrollment.

| API argument/property         | Value and origin                                                      |
| ----------------------------- | --------------------------------------------------------------------- |
| `Salter.raw` / `self.raw`     | The first KDF's 16-byte `derivedSecret`.                              |
| `Salter.signer(code=...)`     | `MtrDex.Ed25519_Seed`, which selects a 32-byte seed.                  |
| `stretch(size=...)`           | 32, passed through as `crypto_pwhash(outlen=32)`.                     |
| `stretch(path=...)`           | `stem + hex(ridx) + hex(kidx+i)`, lowercase hex without zero padding. |
| `stretch(tier=..., temp=...)` | `low`, `False`; selects the fixed second-stage work factors below.    |
| `crypto_pwhash(passwd=...)`   | UTF-8 path bytes, not the user's password.                            |
| `crypto_pwhash(salt=...)`     | `self.raw`, not `publicSalt`.                                         |
| `crypto_pwhash(opslimit=...)` | 2.                                                                    |
| `crypto_pwhash(memlimit=...)` | 67,108,864 bytes (64 MiB).                                            |
| `crypto_pwhash(alg=...)`      | Explicit `crypto_pwhash_ALG_ARGON2ID13`.                              |
| `Signer.raw`                  | The second KDF's 32-byte output seed.                                 |

Conceptually, the existing primitive performs:

```python
# Inside Salter.stretch(size=32, path=path, tier="low", temp=False):
seed = pysodium.crypto_pwhash(
    outlen=32,
    passwd=path,
    salt=self.raw,
    opslimit=2,
    memlimit=67108864,
    alg=pysodium.crypto_pwhash_ALG_ARGON2ID13,
)

# Salter.signer() then constructs Signer from this seed.
# The edge is non-transferable and inception-only; the construction below fixes its evidence.
signer = Signer(raw=seed, code=MtrDex.Ed25519_Seed, transferable=False)

# Inside Signer, for Ed25519:
public_key, signing_key = pysodium.crypto_sign_seed_keypair(seed)
```

The Python wrapper encodes the path for the byte-oriented Argon2 API. The second stage must match
the actual KERIpy/libsodium primitive byte for byte. The outer KDF's explicit four-lane profile is
separate: `crypto_pwhash` exposes no lane-count argument, so matching just time and memory settings
does not establish equivalence with the outer operation.

## Meaning of compatibility and secret lifetime

Compatibility means that the same Salter secret bytes, path, algorithm and parameters produce the
same signing seed and public key in KERIpy and the client implementation. A Python client still
needs diddaemon's outer password/email derivation; an unchanged KERIpy CLI does not implement that
entry flow. Private-key derivation compatibility is not required for KERI signature verification.

The second Argon2 stage is retained for primitive reuse and direct reproducibility, not additional
entropy or an authentication factor. Do not replace it with HKDF expansion, or import a workflow
that truncates a bran or requires an independently random, saved keystore salt.

Passwords remain in client memory only, and nothing secret goes to the server. The edge signing key
is never written to the wallet keystore: the wallet adopts the edge keyless with `makeSignedHab`,
and each session derives the signer again and passes it to `openWebWallet` as `heldSigners`, so it
is held from the moment the wallet opens (its first mailbox poll is signed) until the session
closes.

The client library does keep the 16-byte stretched salt, the edge secret, on the device
(`src/client/device-store.ts`, unencrypted; see `SECURITY.md`), so a reload derives the signer from
it with no password; `keepEdgeSecret(false)` turns that off. Whoever reads it can derive the edge
key: it carries the password's power, though not the password. The wallet's keystore is not
encrypted under anything derived from the password: it opens with the account seed, a random value
custody holds and releases to the root's current edge (`docs/integration.md`, section 2). This
derivation has one purpose, the edge; there is no second password stretch. The wallet's keystore has
no row for the edge key (`tests/client_edge_hab_test.ts`, `tests/helpers/kernel.ts` `enroll`,
`tests/browser/second-origin.spec.ts`). Clear owned intermediate buffers after deriving the required
keys and close the wallet on lock/logout. Runtime copies mean clearing is best effort. The
intermediate adds no recovery dependency: password and email reproduce it after memory is lost.
Detailed public-cache and multi-tab behavior remains to be specified.

The public key permits offline password guessing. The email-derived salt separates work across
emails; it does not prevent targeted guessing. Two KDF stages create no additional password entropy.
The 16-byte intermediate sets a ceiling of 128 bits, and password quality can impose a lower limit.

## Edge establishment boundary

The edge is the path-`00` seed with `transferable=False`: a `B` Ed25519 key that is also the basic
AID. Standard KERIpy inception uses threshold `1`, next threshold `0`, no next-key digests,
witnesses, traits or data, and one valid index-zero controller signature over the exact inception
bytes. The edge is a member of its account's group and reads the group's mailbox with a cigar-signed
poll, which the keri-ts mailbox host checks against the group's current keys.

The implementation exposes a SHA-256 fingerprint of the raw public key, so revocation cannot be
bypassed by re-encoding the same key (for example as a transferable `D` key). The server accepts
only the `B` encoding.

Public evidence is the complete event plus its `ControllerIdxSigs` attachment counter and sole
indexed signature. Validation rejects any other top-level profile, missing or extra signature,
invalid signature, trailing attachment/event material, or a mismatched basic prefix. No edge
rotation, interaction event or dynamic edge-state retrieval is implemented in V1. A single inception
document alone cannot prove that another event does not exist elsewhere; admission still enforces
the application's inception-only edge lifecycle and current association state.

## Custodian key management: separate open design

Reuse of `Salter.stretch()` is the intended primitive-level starting point for evaluating custodian
derivation, not a completed server key-management design. `stretch()` consumes secret `self.raw` and
a completed `path`; it neither accepts nor allocates `pidx`, `ridx` or `kidx`. The creator/manager
layer owns those coordinates, path construction and persisted state.

Before changing custodian key handling, specify secret generation and storage, key-sequence and
multisig/member namespaces, `pidx` allocation/persistence, current/next key progression, and
restart/retry behavior. Explicitly decide how an optional stem interacts with `pidx`: standard
`SaltyCreator` replaces `pidx` when the stem is nonempty. Keeping an API parameter while silently
discarding its intended key-separation effect is not sufficient.

The client profile does not authorize replacing existing custodian secrets, removing keeper storage,
fixing server `pidx` to zero, deriving custodian keys from user passwords, or restricting all server
derivation to the edge's namespace. Server storage protection and authority isolation must be
resolved under the custodian design, with focused derivation and restart/retry evidence.

## Qualification and remaining work

The public fixture (for tenant `default`, with a second tenant's salt and key) records
normalization, framing, `publicSalt`, the 16-byte `derivedSecret`, the path-`00` signing seed, its
raw public key, and the `B` edge's inception body and wire. Its outer KDF comes from the independent
Homebrew libargon2 C implementation with parallelism four. Its inner KDF, Ed25519 material, KERI
inception serialization and signatures come from KERIpy pinned at
`2b19fa875d8c803c613087102db51b9e07124588`, with tier `low` and `temp=False`. The TypeScript tests
reproduce the edge's signed inception wire byte for byte, refuse a transferable-coded edge, and
exercise input limits, malformed Unicode, evidence shape and signature verification.

The production browser path resolves `@noble/hashes` 2.4.0, `cesr-ts` 0.9.2 and `keri-ts` 0.10.5.
The `cesr` Deno import-map name requires an explicit Vite alias and TypeScript path mapping to the
published `cesr-ts` package. The application CSP permits WebAssembly compilation for libsodium;
JavaScript `eval` remains prohibited.

[Six fresh Chromium measurements](evidence/browser-derivation-2026-09-14.json) reproduced the
independent fixture AIDs for both edge types that were compared (the `B` edge is the one kept; the
fixture no longer carries the `E` vector). Median derivation time was 939 ms for B and 1,091 ms for
E. Median renderer high-water RSS was about 261 MiB, with an observed high-water increase of about
133 MiB during derivation. These values include the renderer engine and loaded libraries; the
configured 64 MiB Argon allocation is not the browser's total footprint. The measurements ran under
shared Docker VM load and exclude other browser processes. They are observations, not a latency or
memory guarantee for other devices.

The all-in-one browser journey that ran on September 14 is no longer in the tree
(`tests/browser/signup-demo.spec.ts` replaced it); the following coverage is historical and is not
rerun for the current tree. Fresh-database browser acceptance covered enrollment interrupted by
reload, signer lock and browser history restoration, ordinary root signing, password/email
replacement, optional server signing, and recovery. Old inputs remain denied after replacement;
possession of a reproducible signer alone does not establish accepted multisig membership or API
authorization. Passwords stay local and the derived signer is held only in memory. The library may
keep the stretched salt it derives from (see `SECURITY.md`). Public root history is replayed before
each client contribution.

The production bundle still emits dependency-compatibility and large-chunk advisories. Chromium
executes the tested path; other browser engines and bundle-size optimization have not been
qualified.

## References

- KERIpy reference inspected at `bab95c16e949b61398129a3e41a8f68bad84c94f`:
  [SaltyCreator](https://github.com/WebOfTrust/keripy/blob/bab95c16e949b61398129a3e41a8f68bad84c94f/src/keri/app/keeping.py#L520),
  [Salter](https://github.com/WebOfTrust/keripy/blob/bab95c16e949b61398129a3e41a8f68bad84c94f/src/keri/core/signing.py#L412),
  [Signer](https://github.com/WebOfTrust/keripy/blob/bab95c16e949b61398129a3e41a8f68bad84c94f/src/keri/core/signing.py#L105).
- [Discussion 929](https://github.com/WebOfTrust/keripy/discussions/929) and
  [issue 928](https://github.com/WebOfTrust/keripy/issues/928) explain the path model and its
  sequential uniqueness assumptions.
- [RFC 9106 section 4](https://www.rfc-editor.org/rfc/rfc9106.html#section-4) supplies the outer
  work factors. Our 16-byte output deliberately differs from its second profile's 32-byte output.
- [RFC 8265](https://www.rfc-editor.org/rfc/rfc8265.html) provides precedent for NFC password
  normalization; this design does not claim full conformance to that password profile.
- [Libsodium pwhash API](https://doc.libsodium.org/password_hashing/default_phf) describes the
  second-stage arguments and their units.
